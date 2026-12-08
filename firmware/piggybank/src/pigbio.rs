//! The parts of the piggy bank that run on the Baochip's BIO cores (four small RISC-V cores
//! wired straight to the pins, separate from the main CPU).
//!
//! Core A, "coin latch": sleeps until the coin pin sees an edge, then pushes a timestamp to
//! the main CPU and waits to be re-armed. The edge is caught in hardware, so a contact lasting
//! microseconds is never missed, which polling a pin from the operating system cannot promise.
//!
//! Core B, "voice": turns the output pin into a square wave at an exact frequency (a real tone
//! for a passive piezo; also fine for an LED or an active buzzer). It can also pull the coin
//! pin low for one tick, which gives a built-in self-test of the coin latch with nothing wired.
//!
//!   FIFO1  main CPU -> voice      first two words: output-pin mask, coin-pin mask.
//!                                 then commands: N > 0 = play N cycles; top bit set = self-test pulse
//!   FIFO2  coin latch -> main CPU one word per edge: the core's clock counter
//!   FIFO3  main CPU -> coin latch any word re-arms the latch
use bao1x_api::bio::*;
use bao1x_api::bio_code;
use bao1x_api::bio_resources::*;
use bao1x_api::{IoSetup, IoxDir, IoxEnable, IoxFunction, IoxPort};
use bao1x_hal::bio::{Bio, CoreCsr};
use utralib::utra::bio_bdma;

/// Tone pitch. The slowest tick a BIO core can be given is about 10.7 kHz (a 16-bit divider
/// from the 700 MHz core clock), so the voice core runs at four ticks per tone cycle.
pub const TONE_HZ: u32 = 2_700;
const TICKS_PER_CYCLE: u32 = 4;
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
        // Voice: four ticks per tone cycle.
        let tick = bio_ss
            .init_core(voice_core, voice_code(), CoreConfig { clock_mode: ClockMode::TargetFreqInt(TONE_HZ * TICKS_PER_CYCLE) })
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
            tick_hz: tick.filter(|&hz| hz > 0).unwrap_or(TONE_HZ * TICKS_PER_CYCLE),
            edges: 0,
        })
    }

    /// The pitch actually achieved after clock division.
    pub fn tone_hz(&self) -> u32 { self.tick_hz / TICKS_PER_CYCLE }

    /// Length of the self-test pulse in microseconds (one tick).
    pub fn pulse_us(&self) -> u32 { 1_000_000 / self.tick_hz }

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

    /// Queue a tone of `ms` milliseconds. Returns at once; the voice core plays it.
    pub fn tone(&mut self, ms: u32) {
        let cycles = (self.tone_hz() * ms / 1000).clamp(1, 0x00FF_FFFF);
        self.cmd.csr.wo(bio_bdma::SFR_TXF1, cycles);
    }

    /// Ask the voice core to pull the coin pin low for one tick (about 93 microseconds).
    pub fn self_test_pulse(&mut self) { self.cmd.csr.wo(bio_bdma::SFR_TXF1, SELF_TEST); }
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
    voice_code,
    PIGGY_VOICE_START,
    PIGGY_VOICE_END,
    "mv    x4, x17",         // FIFO1: output pin mask
    "mv    x9, x17",         // FIFO1: coin pin mask (self-test only)
    "mv    x26, x4",         // all pin actions apply to the output pin
    "mv    x24, x4",         // make it an output
    "mv    x23, x0",         // and drive it low
"10:",
    "mv    x6, x17",         // FIFO1: next command (blocks until the main CPU sends one)
    "blt   x6, x0, 50f",     // top bit set: self-test
"20:",                       // play x6 cycles of the tone
    "mv    x20, x0",         // two ticks low...
    "mv    x20, x0",
    "mv    x22, x4",         // pin high
    "mv    x20, x0",         // ...two ticks high
    "mv    x20, x0",
    "mv    x23, x0",         // pin low
    "addi  x6, x6, -1",
    "bne   x6, x0, 20b",
    "j     10b",
"50:",                       // self-test: stand in for a coin by pulling the coin pin to ground.
                             // Only ever driven low, so a real coin on the contacts is harmless.
    "mv    x26, x9",
    "mv    x23, x0",         // value low
    "mv    x24, x9",         // coin pin becomes an output
    "mv    x20, x0",         // hold for one tick
    "mv    x25, x9",         // back to an input: the pull-up takes it high again
    "mv    x26, x4",
    "j     10b"
);
