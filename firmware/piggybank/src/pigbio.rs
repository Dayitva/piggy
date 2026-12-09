//! The parts of the piggy bank that run on the Baochip's BIO cores (four small RISC-V cores
//! wired straight to the pins, separate from the main CPU).
//!
//! Core A, "coin latch": sleeps until the coin pin sees an edge, then pushes a timestamp to
//! the main CPU and waits to be re-armed. The edge is caught in hardware, so a contact lasting
//! microseconds is never missed, which polling a pin from the operating system cannot promise.
//!
//! Core B, "link": a serial transmitter (115200 baud, 8N1) on the link pin. Everything the pig
//! says is repeated here for a radio board such as an ESP32, which only ever sees signatures.
//! It can also pull the coin pin low for ten bit-times, which gives a built-in self-test of
//! the coin latch with nothing wired.
//!
//!   FIFO1  main CPU -> link       first two words: link-pin mask, coin-pin mask.
//!                                 then one word per byte to send; top bit set = self-test pulse
//!   FIFO2  coin latch -> main CPU one word per edge: the core's clock counter
//!   FIFO3  main CPU -> coin latch any word re-arms the latch
use bao1x_api::bio::*;
use bao1x_api::bio_code;
use bao1x_api::bio_resources::*;
use bao1x_api::{IoSetup, IoxDir, IoxEnable, IoxFunction, IoxPort};
use bao1x_hal::bio::{Bio, CoreCsr};
use utralib::utra::bio_bdma;

/// Link speed. The link core's tick is one bit-time.
pub const LINK_BAUD: u32 = 115_200;
const SELF_TEST: u32 = 0x8000_0000;

pub struct PigBio {
    bio_ss: Bio,
    grant: ResourceGrant,
    _cmd_handle: CoreHandle,
    _event_handle: CoreHandle,
    _arm_handle: CoreHandle,
    cmd: CoreCsr,
    event: CoreCsr,
    arm: CoreCsr,
    tick_hz: u32,
    /// edges the coin latch has reported since power-up (for `piggy hw`)
    pub edges: u32,
}

// The CSR views are plain memory-mapped registers owned by this process; access is serialised
// by the Mutex that wraps PigBio.
unsafe impl Send for PigBio {}

impl Resources for PigBio {
    fn resource_spec() -> ResourceSpec {
        ResourceSpec {
            claimer: "Piggybank".to_string(),
            cores: vec![CoreRequirement::Any, CoreRequirement::Any],
            fifos: vec![Fifo::Fifo1, Fifo::Fifo2, Fifo::Fifo3],
            static_pins: vec![],
            dynamic_pin_count: 2,
        }
    }
}

impl Drop for PigBio {
    fn drop(&mut self) {
        for &core in self.grant.cores.iter() {
            self.bio_ss.de_init_core(core).ok();
        }
        self.bio_ss.release_resources(self.grant.grant_id).ok();
    }
}

impl PigBio {
    pub fn new(coin: (IoxPort, u8), out: (IoxPort, u8)) -> Result<Self, String> {
        let coin_bit = port_and_pin_to_bio_bit(coin.0, coin.1).ok_or("coin pin has no BIO mapping")?;
        let out_bit = port_and_pin_to_bio_bit(out.0, out.1).ok_or("output pin has no BIO mapping")?;
        let (coin_mask, out_mask) = (1u32 << coin_bit.value(), 1u32 << out_bit.value());

        // The coin pin idles high through the pad's pull-up; a coin pulls it to ground.
        let iox = bao1x_api::iox::IoxHal::new();
        iox.setup_pin(
            coin.0,
            coin.1,
            Some(IoxDir::Input),
            Some(IoxFunction::Gpio),
            Some(IoxEnable::Enable),
            Some(IoxEnable::Enable),
            None,
            None,
        );

        let mut bio_ss = Bio::new();
        let grant = bio_ss.claim_resources(&Self::resource_spec()).map_err(|e| format!("{:?}", e))?;
        let (latch_core, voice_core) = (grant.cores[0], grant.cores[1]);

        // Coin latch: its "tick" is an edge on the coin pin instead of a clock.
        bio_ss
            .init_core(
                latch_core,
                coin_latch_code(),
                CoreConfig { clock_mode: ClockMode::ExternalPin(BioPin::new(coin_bit.value())) },
            )
            .map_err(|e| format!("{:?}", e))?;
        // Link: one tick per bit.
        let tick = bio_ss
            .init_core(voice_core, link_code(), CoreConfig { clock_mode: ClockMode::TargetFreqInt(LINK_BAUD) })
            .map_err(|e| format!("{:?}", e))?;

        let claimer = Self::resource_spec().claimer;
        bio_ss.claim_dynamic_pin(coin_bit.value(), &claimer).map_err(|e| format!("{:?}", e))?;
        bio_ss.claim_dynamic_pin(out_bit.value(), &claimer).map_err(|e| format!("{:?}", e))?;
        let mut io = IoConfig::default();
        io.mapped = coin_mask | out_mask;
        io.mode = IoConfigMode::SetOnly;
        bio_ss.setup_io_config(io).map_err(|e| format!("{:?}", e))?;

        // safety: the handles are stored in the struct next to the CSR views made from them
        let cmd_handle = unsafe { bio_ss.get_core_handle(Fifo::Fifo1) }.map_err(|e| format!("{:?}", e))?.ok_or("no FIFO1")?;
        let event_handle = unsafe { bio_ss.get_core_handle(Fifo::Fifo2) }.map_err(|e| format!("{:?}", e))?.ok_or("no FIFO2")?;
        let arm_handle = unsafe { bio_ss.get_core_handle(Fifo::Fifo3) }.map_err(|e| format!("{:?}", e))?.ok_or("no FIFO3")?;
        let mut cmd = CoreCsr::from_handle(&cmd_handle);
        let event = CoreCsr::from_handle(&event_handle);
        let arm = CoreCsr::from_handle(&arm_handle);

        bio_ss.set_core_run_state(&grant, true);
        cmd.csr.wo(bio_bdma::SFR_TXF1, out_mask);
        cmd.csr.wo(bio_bdma::SFR_TXF1, coin_mask);

        Ok(Self {
            bio_ss,
            grant,
            _cmd_handle: cmd_handle,
            _event_handle: event_handle,
            _arm_handle: arm_handle,
            cmd,
            event,
            arm,
            tick_hz: tick.filter(|&hz| hz > 0).unwrap_or(LINK_BAUD),
            edges: 0,
        })
    }

    /// The link speed actually achieved after clock division.
    pub fn baud(&self) -> u32 { self.tick_hz }

    /// Length of the self-test pulse in microseconds (ten bit-times).
    pub fn pulse_us(&self) -> u32 { 10_000_000 / self.tick_hz }

    /// Has the coin latch caught an edge? Returns the core's clock stamp for it.
    pub fn take_edge(&mut self) -> Option<u32> {
        if self.event.csr.rf(bio_bdma::SFR_FLEVEL_PCLK_REGFIFO_LEVEL2) == 0 {
            return None;
        }
        self.edges = self.edges.wrapping_add(1);
        Some(self.event.csr.r(bio_bdma::SFR_RXF2) & 0x3FFF_FFFF)
    }

    /// Let the coin latch wait for the next edge.
    pub fn rearm(&mut self) { self.arm.csr.wo(bio_bdma::SFR_TXF3, 1); }

    /// Hold the link pin low for `ms` milliseconds, then return it to idle high. A receiver sees
    /// this as a "break"; reading the pin meanwhile shows whether the BIO really drives it.
    pub fn link_break(&mut self, ms: u32) {
        let ticks = (self.tick_hz / 1000 * ms).clamp(1, 0x00FF_FFFF);
        self.cmd.csr.wo(bio_bdma::SFR_TXF1, 0x4000_0000 | ticks);
    }

    /// Bytes queued for the link core and not yet picked up by it.
    pub fn link_backlog(&self) -> u32 { self.cmd.csr.rf(bio_bdma::SFR_FLEVEL_PCLK_REGFIFO_LEVEL1) }

    /// Send one line out of the link pin, followed by " ~" and a CRC-16 of the line in hex so
    /// the receiver can discard a damaged copy. Blocks until every byte is queued (a
    /// 210-character line takes about 20 ms on the wire).
    pub fn link_send(&mut self, line: &str) {
        let tail = format!(" ~{:04x}\r\n", crc16(line.as_bytes()));
        for &byte in line.as_bytes().iter().chain(tail.as_bytes()) {
            // the FIFO holds 8 words; wait for room so the link core never has bytes dropped
            // Wait by spinning, not by yielding. If this thread gives up the processor while
            // nothing else needs it, the system idles the main CPU, and the BIO core's clock
            // shifts with it: the bits on the wire come out at the wrong speed. That only shows
            // when nothing else is keeping the CPU busy, such as with no USB host attached.
            while self.cmd.csr.rf(bio_bdma::SFR_FLEVEL_PCLK_REGFIFO_LEVEL1) >= 7 {
                core::hint::spin_loop();
            }
            self.cmd.csr.wo(bio_bdma::SFR_TXF1, byte as u32);
        }
        // Stay awake until the last queued byte has fully left the pin.
        while self.cmd.csr.rf(bio_bdma::SFR_FLEVEL_PCLK_REGFIFO_LEVEL1) > 0 {
            core::hint::spin_loop();
        }
        let done = self.cmd.csr.r(bio_bdma::SFR_FLEVEL); // a register read is a fixed, small delay
        for _ in 0..40_000 {
            core::hint::black_box(done);
            core::hint::spin_loop();
        }
    }

    /// Ask the link core to pull the coin pin low for ten bit-times (about 87 microseconds).
    pub fn self_test_pulse(&mut self) { self.cmd.csr.wo(bio_bdma::SFR_TXF1, SELF_TEST); }
}

/// CRC-16/CCITT-FALSE (polynomial 0x1021, start 0xFFFF).
pub fn crc16(data: &[u8]) -> u16 {
    let mut crc: u16 = 0xFFFF;
    for &b in data {
        crc ^= (b as u16) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { (crc << 1) ^ 0x1021 } else { crc << 1 };
        }
    }
    crc
}

#[rustfmt::skip]
bio_code!(
    coin_latch_code,
    PIGGY_COIN_LATCH_START,
    PIGGY_COIN_LATCH_END,
"10:",
    "mv    x20, x0",         // sleep until the coin pin sees an edge (this core's tick source)
    "mv    x18, x31",        // FIFO2 <- clock stamp: tell the main CPU a coin went past
    "mv    x5, x19",         // FIFO3 -> wait here until the main CPU re-arms us
    "j     10b"
);

#[rustfmt::skip]
bio_code!(
    link_code,
    PIGGY_LINK_START,
    PIGGY_LINK_END,
    "mv    x4, x17",         // FIFO1: link pin mask
    "mv    x9, x17",         // FIFO1: coin pin mask (self-test only)
    "mv    x26, x4",         // all pin actions apply to the link pin
    "mv    x24, x4",         // make it an output
    "mv    x22, x4",         // serial lines idle high
"10:",
    "mv    x6, x17",         // FIFO1: next byte (blocks until the main CPU sends one)
    "blt   x6, x0, 50f",     // top bit set: self-test
    "srli  x8, x6, 30",
    "bne   x8, x0, 60f",     // bit 30 set: hold the line low (link test)
    "li    x7, 8",           // eight data bits
    "mv    x20, x0",         // wait for a tick, then...
    "mv    x23, x0",         // ...start bit: low
"20:",
    "andi  x8, x6, 1",       // next bit, least significant first
    "mv    x20, x0",         // one bit-time
    "beq   x8, x0, 21f",
    "mv    x22, x4",         // a 1: high
    "j     22f",
"21:",
    "mv    x23, x0",         // a 0: low
"22:",
    "srli  x6, x6, 1",
    "addi  x7, x7, -1",
    "bne   x7, x0, 20b",
    "mv    x20, x0",
    "mv    x22, x4",         // stop bit: high
    "mv    x20, x0",         // hold it for a full bit-time
    "j     10b",
"50:",                       // self-test: stand in for a coin by pulling the coin pin to ground.
                             // Only ever driven low, so a real coin on the contacts is harmless.
    "mv    x26, x9",
    "mv    x23, x0",         // value low
    "mv    x24, x9",         // coin pin becomes an output
    "li    x7, 10",
"51:",
    "mv    x20, x0",         // hold for ten bit-times
    "addi  x7, x7, -1",
    "bne   x7, x0, 51b",
    "mv    x25, x9",         // back to an input: the pull-up takes it high again
    "mv    x26, x4",
    "j     10b",
"60:",                       // link test: hold the link pin low for the low 24 bits' worth of ticks
    "slli  x7, x6, 8",
    "srli  x7, x7, 8",
    "mv    x23, x0",         // low
"61:",
    "mv    x20, x0",
    "addi  x7, x7, -1",
    "bne   x7, x0, 61b",
    "mv    x22, x4",         // back to idle high
    "j     10b"
);
