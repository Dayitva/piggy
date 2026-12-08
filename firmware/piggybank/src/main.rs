//! Piggy bank firmware for the Baochip Dabao board.
//!
//! The board sits behind a coin slot. It keeps a secp256k1 key that never leaves the chip and
//! one number: how many coins have ever been dropped in. After every coin it signs that running
//! total and prints it on the USB serial port, where a host relays it to the PiggyBank contract.
//!
//! What runs where on the chip:
//!   - BIO core A latches the coin pulse in hardware; BIO core B makes the tone (see pigbio.rs)
//!   - the key, contract domain and coin count live in on-chip RRAM data slots
//!   - the key is generated from the on-chip TRNG
//!   - optionally the coin count lives in the chip's one-way counters (`piggy counter`)
//!
//! Serial protocol (one line each way, see app/src/protocol.ts):
//!   piggy id                 -> PIGGY id addr=0x.. total=N domain=0x..
//!   piggy hw                 -> PIGGY hw sense=bio|gpio tone=.. count=.. edges=N
//!   piggy selftest           -> PIGGY selftest ok|failed (fires a ~93 us pulse at the coin latch)
//!   piggy domain <64 hex>    -> PIGGY domain ok
//!   piggy adopt <40 hex>     -> PIGGY adopt owner=0x.. total=N sig=0x..
//!   piggy coins              -> PIGGY coins total=N sig=0x..
//!   piggy drop               -> counts one coin, as if the sensor fired
//!   piggy oink [n]           -> n beeps on the output pin
//!   piggy counter            -> PIGGY counter mode=stored|hardware ...
//!   piggy autostart [on|off] -> PIGGY autostart on|off. "on" makes the board start the piggy
//!                               bank as soon as it gets power (hold PROG while plugging in
//!                               to reach the bootloader instead). No argument: just report.
//!   piggy reboot             -> restarts the board
//!   piggy out <PA..PF> <n>   -> sets the output pin (restart to apply)
//!   piggy pin <PA..PF> <n>   -> sets the coin pin (restart to apply)
//!   (coin sensor fires)      -> PIGGY coins total=N sig=0x..
mod pigbio;
mod piggy;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use bao1x_api::*;
use usb_bao1x::UsbHid;

/// Two edges closer together than this are one coin (contact bounce, or a coin rattling past).
const COIN_GAP_MS: u64 = 80;
/// How long to leave the latch disarmed after an edge, so bounce has died down.
const SETTLE_MS: usize = 25;

/// Send one protocol line to the host over USB serial. (println! only reaches the physical
/// UART unless the debug console is hooked, which would also swallow our input.)
fn emit(usb: &UsbHid, line: &str) {
    let mut data = Vec::with_capacity(line.len() + 2);
    data.extend_from_slice(line.as_bytes());
    data.extend_from_slice(b"\r\n");
    let mut sent = 0;
    for _ in 0..8 {
        match usb.serial_send(&data[sent..]) {
            Ok(n) => sent += n,
            Err(_) => break,
        }
        if sent >= data.len() {
            break;
        }
    }
    log::info!("{}", line);
}

fn main() {
    log_server::init_wait().unwrap();
    log::set_max_level(log::LevelFilter::Info);
    let tt = ticktimer::Ticktimer::new().unwrap();

    let hal = bao1x_hal_service::Hal::new();
    hal.set_preemption(true);
    tt.sleep_ms(500).ok(); // let the system services come up

    let xns = xous_names::XousNames::new().unwrap();
    let bank = Arc::new(Mutex::new(piggy::Piggy::load(&xns)));
    let (port, pin) = bank.lock().unwrap().sensor_pin();
    let (out_port, out_pin) = bank.lock().unwrap().reaction_pin();

    // Preferred: coin sensing and sound on the BIO cores. If the BIO can't be claimed, fall
    // back to polling the pin and switching the output from the main CPU.
    let bio = match pigbio::PigBio::new((port, pin), (out_port, out_pin)) {
        Ok(b) => Some(Arc::new(Mutex::new(b))),
        Err(e) => {
            log::warn!("BIO unavailable ({}); using plain GPIO", e);
            None
        }
    };
    // Set while `piggy selftest` is waiting for its own pulse, so that pulse is never a coin.
    let self_testing = Arc::new(AtomicBool::new(false));
    let self_test_caught = Arc::new(AtomicBool::new(false));

    let iox = IoxHal::new();
    if bio.is_none() {
        iox.setup_pin(
            out_port,
            out_pin,
            Some(IoxDir::Output),
            Some(IoxFunction::Gpio),
            None,
            None,
            Some(IoxEnable::Enable),
            Some(IoxDriveStrength::Drive4mA),
        );
        iox.set_gpio_pin_value(out_port, out_pin, IoxValue::Low);
    }

    std::thread::spawn({
        let bank = bank.clone();
        let bio = bio.clone();
        let self_testing = self_testing.clone();
        let self_test_caught = self_test_caught.clone();
        move || {
            let tt = ticktimer::Ticktimer::new().unwrap();
            let usb = UsbHid::new();
            match bio {
                Some(bio) => {
                    let mut last_edge: u64 = 0;
                    // Handing the pin over to the BIO produces one stray edge at power-up.
                    // Nothing in the first half second is a coin.
                    let quiet_until = tt.elapsed_ms() + 500;
                    loop {
                        tt.sleep_ms(2).ok();
                        if bio.lock().unwrap().take_edge().is_none() {
                            continue;
                        }
                        let now = tt.elapsed_ms();
                        let is_new_coin = last_edge == 0 || now.saturating_sub(last_edge) >= COIN_GAP_MS;
                        last_edge = now.max(1);
                        if self_testing.load(Ordering::SeqCst) {
                            self_test_caught.store(true, Ordering::SeqCst);
                        } else if is_new_coin && now >= quiet_until {
                            let line = bank.lock().unwrap().coin();
                            emit(&usb, &line);
                            bio.lock().unwrap().tone(60);
                        }
                        tt.sleep_ms(SETTLE_MS).ok();
                        bio.lock().unwrap().rearm();
                    }
                }
                None => {
                    let iox = IoxHal::new();
                    iox.setup_pin(
                        port,
                        pin,
                        Some(IoxDir::Input),
                        Some(IoxFunction::Gpio),
                        Some(IoxEnable::Enable), // schmitt trigger
                        Some(IoxEnable::Enable), // pull-up
                        None,
                        None,
                    );
                    // Only count after the line has rested high for a while.
                    const REST_MS: u32 = 40;
                    const POLL_MS: usize = 2;
                    let mut rested_ms: u32 = 0;
                    loop {
                        tt.sleep_ms(POLL_MS).ok();
                        if iox.get_gpio_pin_value(port, pin) == IoxValue::Low {
                            if rested_ms >= REST_MS {
                                let line = bank.lock().unwrap().coin();
                                emit(&usb, &line);
                                iox.set_gpio_pin_value(out_port, out_pin, IoxValue::High);
                                tt.sleep_ms(60).ok();
                                iox.set_gpio_pin_value(out_port, out_pin, IoxValue::Low);
                            }
                            rested_ms = 0;
                        } else {
                            rested_ms = rested_ms.saturating_add(POLL_MS as u32);
                        }
                    }
                }
            }
        }
    });

    // n beeps on the output pin
    let beep = |times: u32, on_ms: u32| {
        for i in 0..times {
            match &bio {
                Some(b) => {
                    b.lock().unwrap().tone(on_ms);
                    tt.sleep_ms(on_ms as usize).ok();
                }
                None => {
                    iox.set_gpio_pin_value(out_port, out_pin, IoxValue::High);
                    tt.sleep_ms(on_ms as usize).ok();
                    iox.set_gpio_pin_value(out_port, out_pin, IoxValue::Low);
                }
            }
            if i + 1 < times {
                tt.sleep_ms(110).ok();
            }
        }
    };

    // Command loop on the USB serial port.
    let usb = UsbHid::new();
    let ready = bank.lock().unwrap().id_line().replacen("PIGGY id", "PIGGY ready", 1);
    emit(&usb, &ready);
    loop {
        let raw = usb.serial_wait_ascii(Some('\n'));
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if line == "piggy reboot" {
            emit(&usb, "PIGGY reboot ok");
            tt.sleep_ms(200).ok();
            let susres = susres::Susres::new_without_hook(&xns).unwrap();
            susres.reboot(true).ok();
            continue;
        }
        if line == "piggy hw" {
            let counter = bank.lock().unwrap().counter_line();
            let count = if counter.contains("mode=hardware") { "one-way-counter" } else { "rram-slots" };
            let reply = match &bio {
                Some(b) => {
                    let b = b.lock().unwrap();
                    format!("PIGGY hw sense=bio tone=bio@{}Hz key=trng+rram count={} edges={}", b.tone_hz(), count, b.edges)
                }
                None => format!("PIGGY hw sense=gpio tone=gpio key=trng+rram count={} edges=0", count),
            };
            emit(&usb, &reply);
            continue;
        }
        if line == "piggy selftest" {
            let Some(b) = &bio else {
                emit(&usb, "PIGGY selftest failed (BIO not in use)");
                continue;
            };
            // Wait out any coin still settling, then fire one short pulse at the coin latch.
            tt.sleep_ms(COIN_GAP_MS as usize + SETTLE_MS).ok();
            self_test_caught.store(false, Ordering::SeqCst);
            self_testing.store(true, Ordering::SeqCst);
            b.lock().unwrap().self_test_pulse();
            let mut waited = 0;
            while !self_test_caught.load(Ordering::SeqCst) && waited < 300 {
                tt.sleep_ms(5).ok();
                waited += 5;
            }
            tt.sleep_ms(COIN_GAP_MS as usize + SETTLE_MS).ok(); // swallow the pulse's other edge too
            self_testing.store(false, Ordering::SeqCst);
            let pulse_us = b.lock().unwrap().pulse_us();
            emit(
                &usb,
                &if self_test_caught.load(Ordering::SeqCst) {
                    format!("PIGGY selftest ok caught a {} us pulse on the coin pin; no coin counted", pulse_us)
                } else {
                    format!("PIGGY selftest failed: a {} us pulse on the coin pin was not seen", pulse_us)
                },
            );
            continue;
        }
        if line == "piggy autostart" || line.starts_with("piggy autostart ") {
            // The bootloader waits for a `boot` command when its "bootwait" flag is on.
            // Autostart is simply that flag turned off. The flag is a one-way counter under
            // the hood, so only touch it when the state actually has to change.
            let store = keystore::Keystore::new(&xns);
            let waiting = store.bootwait(None).unwrap_or(true);
            let want_wait = match line[15..].trim() {
                "on" => Some(false),
                "off" => Some(true),
                _ => None,
            };
            let now_waiting = match want_wait {
                Some(w) if w != waiting => {
                    store.bootwait(Some(w)).ok();
                    store.bootwait(None).unwrap_or(w)
                }
                _ => waiting,
            };
            emit(&usb, if now_waiting { "PIGGY autostart off" } else { "PIGGY autostart on" });
            continue;
        }
        if line == "piggy oink" || line.starts_with("piggy oink ") {
            let n = line[10..].trim().parse::<u32>().unwrap_or(2).clamp(1, 6);
            emit(&usb, "PIGGY oink ok");
            beep(n, 110);
            continue;
        }
        let reply = bank.lock().unwrap().command(line);
        if line == "piggy drop" {
            beep(1, 60);
        }
        if let Some(reply) = reply {
            emit(&usb, &reply);
        }
    }
}
