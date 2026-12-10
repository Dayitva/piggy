//! Piggy bank firmware for the Baochip Dabao board.
//!
//! The board sits behind a coin slot. It keeps a secp256k1 key that never leaves the chip and
//! one number: how many coins have ever been dropped in. After every coin it signs that running
//! total and prints it on the USB serial port, where a host relays it to the PiggyBank contract.
//!
//! What runs where on the chip:
//!   - BIO core A latches the coin pulse in hardware; BIO core B is a serial transmitter that
//!     repeats every line for a radio board (see pigbio.rs)
//!   - the key, contract domain and coin count live in on-chip RRAM data slots
//!   - the key is generated from the on-chip TRNG
//!   - optionally the coin count lives in the chip's one-way counters (`piggy counter`)
//!
//! Serial protocol (one line each way, see app/src/protocol.ts):
//!   piggy id                 -> PIGGY id addr=0x.. total=N domain=0x..
//!   piggy hw                 -> PIGGY hw sense=bio|gpio tone=.. count=.. edges=N
//!   piggy selftest           -> PIGGY selftest ok|failed (fires a ~87 us pulse at the coin latch)
//!   piggy domain <64 hex>    -> PIGGY domain ok
//!   piggy adopt <40 hex>     -> PIGGY adopt owner=0x.. total=N sig=0x..
//!   piggy coins              -> PIGGY coins total=N sig=0x..
//!   piggy drop               -> counts one coin, as if the sensor fired
//!   piggy oink [n]           -> PIGGY oink n (the radio board beeps n times when it hears this)
//!   piggy light green|red    -> lights that LED for 1.5 s (the relay sends this after each
//!                               purchase: green = bought, red = not bought). If no answer
//!                               comes within 8 s of a coin, red blinks twice by itself:
//!                               the coin is counted and will be bought later.
//!   piggy key [test]         -> PIGGY key plain|wrapped. "test" tries the chip's key wrapping
//!                               on a throwaway value and changes nothing.
//!   piggy counter            -> PIGGY counter mode=stored|hardware ...
//!   piggy autostart [on|off] -> PIGGY autostart on|off. "on" makes the board start the piggy
//!                               bank as soon as it gets power (hold PROG while plugging in
//!                               to reach the bootloader instead). No argument: just report.
//!   piggy reboot             -> restarts the board
//!   piggy out <PA..PF> <n>   -> sets the link pin (restart to apply). Default PB2.
//!   piggy pin <PA..PF> <n>   -> sets the coin pin (restart to apply)
//!   (coin sensor fires)      -> PIGGY coins total=N sig=0x..
mod pigbio;
mod piggy;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use bao1x_api::*;
use usb_bao1x::UsbHid;

/// Two edges closer together than this are one coin (contact bounce, or a coin rattling past).
const COIN_GAP_MS: u64 = 80;
/// How long to leave the latch disarmed after an edge, so bounce has died down.
const SETTLE_MS: usize = 25;

/// Status LEDs, driven as plain GPIO. Each sits next to a GND pad on the Dabao's edge, so an
/// LED's two legs (2.54 mm apart) reach the pin and ground directly: green on PB1 with the GND
/// below it, red on PB12 with the GND below it.
const GREEN_LED: (IoxPort, u8) = (IoxPort::PB, 1);
const RED_LED: (IoxPort, u8) = (IoxPort::PB, 12);
const LIGHT_MS: u32 = 1500;
/// How long to wait for the relay to report on a coin before blinking "saved for later".
const ANSWER_WAIT_MS: u32 = 8000;
/// Is the deadline `until` still ahead of `now`? (32-bit millisecond clock, wrap-safe.)
fn before(now: u32, until: u32) -> bool { (until.wrapping_sub(now) as i32) > 0 }

/// The BIO link transmitter, once it is up. Everything said over USB is repeated on it.
static LINK: OnceLock<Arc<Mutex<pigbio::PigBio>>> = OnceLock::new();
/// The newest signed coin total. It is repeated on the link (twice quickly after it changes,
/// then every few seconds) so that one damaged or missed transmission can never lose a coin,
/// and so a radio board that restarts learns the total again within seconds.
static LATEST_COINS: Mutex<String> = Mutex::new(String::new());
static QUICK_REPEATS: AtomicU32 = AtomicU32::new(0);
const QUICK_REPEAT_MS: u64 = 250;
const SLOW_REPEAT_MS: u64 = 4000;

/// Send one protocol line to the host over USB serial, and out of the link pin. (println! only reaches the physical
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
    if let Some(link) = LINK.get() {
        link.lock().unwrap().link_send(line);
    }
    if line.starts_with("PIGGY coins ") {
        *LATEST_COINS.lock().unwrap() = line.to_string();
        QUICK_REPEATS.store(2, Ordering::SeqCst);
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
    if let Some(b) = &bio {
        LINK.set(b.clone()).ok();
    }
    *LATEST_COINS.lock().unwrap() = bank.lock().unwrap().coins_line();
    // Set while `piggy selftest` is waiting for its own pulse, so that pulse is never a coin.
    let self_testing = Arc::new(AtomicBool::new(false));
    let self_test_caught = Arc::new(AtomicBool::new(false));
    // When the last coin was counted, if nobody has yet said how its purchase went (0 = none).
    // If no answer comes, the red LED blinks twice: "counted and saved, not bought yet".
    let unanswered_since = Arc::new(AtomicU32::new(0));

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
        let unanswered_since = unanswered_since.clone();
        move || {
            let tt = ticktimer::Ticktimer::new().unwrap();
            let usb = UsbHid::new();
            match bio {
                Some(bio) => {
                    let mut last_edge: u64 = 0;
                    // Handing the pin over to the BIO produces one stray edge at power-up.
                    // Nothing in the first half second is a coin.
                    let quiet_until = tt.elapsed_ms() + 500;
                    let mut last_repeat: u64 = 0;
                    loop {
                        tt.sleep_ms(2).ok();
                        if bio.lock().unwrap().take_edge().is_none() {
                            // nothing at the coin slot: repeat the latest total on the link when due
                            let now = tt.elapsed_ms();
                            let quick = QUICK_REPEATS.load(Ordering::SeqCst) > 0;
                            if now.saturating_sub(last_repeat) >= if quick { QUICK_REPEAT_MS } else { SLOW_REPEAT_MS } {
                                last_repeat = now;
                                if quick {
                                    QUICK_REPEATS.fetch_sub(1, Ordering::SeqCst);
                                }
                                let line = LATEST_COINS.lock().unwrap().clone();
                                if !line.is_empty() {
                                    bio.lock().unwrap().link_send(&line);
                                }
                            }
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
                            unanswered_since.store((tt.elapsed_ms() as u32) | 1, Ordering::SeqCst);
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
                                unanswered_since.store((tt.elapsed_ms() as u32) | 1, Ordering::SeqCst);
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

    // Status LEDs: each stays lit until its deadline (a tick-timer time in ms) passes.
    let green_until = Arc::new(AtomicU32::new(0));
    let red_until = Arc::new(AtomicU32::new(0));
    let (coin_pin, out_pin_pair) = ((port, pin), (out_port, out_pin));
    let leds_usable = [GREEN_LED, RED_LED]
        .iter()
        .all(|l| (l.0 as u32, l.1) != (coin_pin.0 as u32, coin_pin.1) && (l.0 as u32, l.1) != (out_pin_pair.0 as u32, out_pin_pair.1));
    if leds_usable {
        std::thread::spawn({
            let (green_until, red_until) = (green_until.clone(), red_until.clone());
            let unanswered_since = unanswered_since.clone();
            move || {
                let tt = ticktimer::Ticktimer::new().unwrap();
                let iox = IoxHal::new();
                for led in [GREEN_LED, RED_LED] {
                    iox.setup_pin(
                        led.0,
                        led.1,
                        Some(IoxDir::Output),
                        Some(IoxFunction::Gpio),
                        None,
                        None,
                        Some(IoxEnable::Enable),
                        Some(IoxDriveStrength::Drive4mA),
                    );
                    iox.set_gpio_pin_value(led.0, led.1, IoxValue::Low);
                }
                // lamp test at power-up: green, then red
                for led in [GREEN_LED, RED_LED] {
                    iox.set_gpio_pin_value(led.0, led.1, IoxValue::High);
                    tt.sleep_ms(300).ok();
                    iox.set_gpio_pin_value(led.0, led.1, IoxValue::Low);
                }
                let mut shown = (false, false);
                loop {
                    tt.sleep_ms(20).ok();
                    let now = tt.elapsed_ms() as u32;
                    let since = unanswered_since.load(Ordering::SeqCst);
                    if since != 0 && now.wrapping_sub(since) > ANSWER_WAIT_MS {
                        unanswered_since.store(0, Ordering::SeqCst);
                        for _ in 0..2 {
                            iox.set_gpio_pin_value(RED_LED.0, RED_LED.1, IoxValue::High);
                            tt.sleep_ms(150).ok();
                            iox.set_gpio_pin_value(RED_LED.0, RED_LED.1, IoxValue::Low);
                            tt.sleep_ms(150).ok();
                        }
                        shown.1 = false;
                        continue;
                    }
                    let want = (before(now, green_until.load(Ordering::SeqCst)), before(now, red_until.load(Ordering::SeqCst)));
                    if want.0 != shown.0 {
                        iox.set_gpio_pin_value(GREEN_LED.0, GREEN_LED.1, if want.0 { IoxValue::High } else { IoxValue::Low });
                    }
                    if want.1 != shown.1 {
                        iox.set_gpio_pin_value(RED_LED.0, RED_LED.1, if want.1 { IoxValue::High } else { IoxValue::Low });
                    }
                    shown = want;
                }
            }
        });
    }

    // n pulses on the output pin. Only used without the BIO: with it, that pin is the serial
    // link, and sound is the radio board's job (it hears "PIGGY oink" and every coin line).
    let beep = |times: u32, on_ms: u32| {
        if bio.is_some() {
            return;
        }
        for i in 0..times {
            iox.set_gpio_pin_value(out_port, out_pin, IoxValue::High);
            tt.sleep_ms(on_ms as usize).ok();
            iox.set_gpio_pin_value(out_port, out_pin, IoxValue::Low);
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
            let key = if bank.lock().unwrap().key_wrapped() { "trng+wrapped" } else { "trng+rram" };
            let reply = match &bio {
                Some(b) => {
                    let b = b.lock().unwrap();
                    format!("PIGGY hw sense=bio link=bio-uart@{}baud key={} count={} edges={}", b.baud(), key, count, b.edges)
                }
                None => format!("PIGGY hw sense=gpio link=none key={} count={} edges=0", key, count),
            };
            emit(&usb, &reply);
            continue;
        }
        if line == "piggy linktest" {
            let Some(b) = &bio else {
                emit(&usb, "PIGGY linktest failed (BIO not in use)");
                continue;
            };
            let read = || if iox.get_gpio_pin_value(out_port, out_pin) == IoxValue::High { 1 } else { 0 };
            let before = read();
            b.lock().unwrap().link_break(600);
            tt.sleep_ms(250).ok();
            let during = read();
            tt.sleep_ms(600).ok();
            let after = read();
            let verdict = if (before, during, after) == (1, 0, 1) { "ok" } else { "failed" };
            emit(&usb, &format!("PIGGY linktest {} pin idle={} held_low={} released={}", verdict, before, during, after));
            continue;
        }
        if line == "piggy pins" {
            // Debug: what level each pad we use is actually at, read back through the GPIO block.
            let lvl = |port: IoxPort, pin: u8| if iox.get_gpio_pin_value(port, pin) == IoxValue::High { 1 } else { 0 };
            let fifo = bio.as_ref().map(|b| b.lock().unwrap().link_backlog()).unwrap_or(0);
            let reply = format!(
                "PIGGY pins PB1={} PB2={} PB3={} PB4={} PB5={} PB12={} link_backlog={}",
                lvl(IoxPort::PB, 1), lvl(IoxPort::PB, 2), lvl(IoxPort::PB, 3), lvl(IoxPort::PB, 4), lvl(IoxPort::PB, 5), lvl(IoxPort::PB, 12), fifo
            );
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
        if line == "piggy light green" || line == "piggy light red" {
            let now = tt.elapsed_ms() as u32;
            unanswered_since.store(0, Ordering::SeqCst);
            let (on, off) = if line.ends_with("green") { (&green_until, &red_until) } else { (&red_until, &green_until) };
            on.store(now.wrapping_add(LIGHT_MS), Ordering::SeqCst);
            off.store(now, Ordering::SeqCst);
            // repeated on the link, so a radio board holding the LEDs lights the same one
            emit(&usb, if line.ends_with("green") { "PIGGY light green" } else { "PIGGY light red" });
            continue;
        }
        if line == "piggy oink" || line.starts_with("piggy oink ") {
            let n = line[10..].trim().parse::<u32>().unwrap_or(2).clamp(1, 6);
            emit(&usb, &format!("PIGGY oink {}", n));
            beep(n, 110);
            continue;
        }
        let reply = bank.lock().unwrap().command(line);
        if line == "piggy drop" {
            unanswered_since.store((tt.elapsed_ms() as u32) | 1, Ordering::SeqCst);
            beep(1, 60);
        }
        if let Some(reply) = reply {
            emit(&usb, &reply);
        }
    }
}
