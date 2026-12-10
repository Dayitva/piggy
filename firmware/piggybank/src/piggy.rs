use bao1x_api::IoxPort;
use bao1x_hal_service::trng::Trng;
use k256::ecdsa::SigningKey;
use keystore::Keystore;
use sha3::{Digest, Keccak256};

// State lives in the chip's application data slots (32 bytes each, in on-chip RRAM).
const SLOT_BASE: usize = 1024;
const SLOT_MARK: usize = SLOT_BASE;
const SLOT_KEY: usize = SLOT_BASE + 1;
const SLOT_DOMAIN: usize = SLOT_BASE + 2;
// The coin count alternates between two slots so a power cut mid-write can never lose it:
// whichever slot holds the larger valid value wins.
const SLOT_COUNT_A: usize = SLOT_BASE + 3;
const SLOT_COUNT_B: usize = SLOT_BASE + 4;
const SLOT_CONFIG: usize = SLOT_BASE + 5;

// Optional tamper-proof coin count: the chip's one-way counters. They can only go up, even
// if the firmware is replaced, but each is good for about 10,000 increments and can never be
// reset, so this mode is opt-in. Counters 192..224 are chained: 32 x 9,900 coins.
const OWC_FIRST: usize = 192;
const OWC_COUNT: usize = 32;
const OWC_FULL: u32 = 9_900;
/// Largest catch-up allowed when switching an already-used pig to hardware counting.
const OWC_MAX_CATCH_UP: u64 = 400;
pub const HARDWARE_CONFIRM: &str = "PERMANENT";

// Optional: keep the signing key wrapped (AES key-wrap under a key derived inside the chip's
// key store, which this firmware cannot read). The wrapped key is 40 bytes across two slots;
// byte 8 of the second slot marks it as present. Once wrapped, the plain copy is erased, so
// what sits in storage is useless without this chip.
const SLOT_WRAP_A: usize = SLOT_BASE + 6;
const SLOT_WRAP_B: usize = SLOT_BASE + 7;
const WRAP_DOMAIN: &str = "piggybank-device-key";
pub const WRAP_CONFIRM: &str = "PERMANENT";

const MARK: &[u8; 32] = b"PIGGYBANK-STATE-v1\0\0\0\0\0\0\0\0\0\0\0\0\0\0";
const DEFAULT_PORT: u8 = 1; // PB
const DEFAULT_PIN: u8 = 4; // PB4 = header pin 34, next to GND on pin 33
// Reaction output (LED or active buzzer): config bytes 2,3 hold port/pin once byte 4 is 1.
const DEFAULT_OUT_PORT: u8 = 1; // PB
// PB2. Deliberately not PB3 or PB5: those are the pads either side of the coin pin and its
// ground, and are left as inputs so a coin that touches them by accident shorts nothing.
const DEFAULT_OUT_PIN: u8 = 2;

pub struct Piggy {
    store: Keystore,
    key: SigningKey,
    address: [u8; 20],
    domain: [u8; 32],
    total: u64,
    port: u8,
    pin: u8,
    out_port: u8,
    out_pin: u8,
    hardware_count: bool,
    wrapper: Keystore,
    key_wrapped: bool,
}

impl Piggy {
    pub fn load(xns: &xous_names::XousNames) -> Self {
        let store = Keystore::new(xns);
        let fresh = store.read_app_key(SLOT_MARK).map(|m| &m != MARK).unwrap_or(true);
        if fresh {
            log::info!("first run: generating device key");
            let trng = Trng::new(xns).expect("no TRNG");
            let key_bytes = loop {
                let mut candidate = [0u8; 32];
                for chunk in candidate.chunks_mut(4) {
                    chunk.copy_from_slice(&trng.get_u32().expect("TRNG failed").to_le_bytes());
                }
                if SigningKey::from_slice(&candidate).is_ok() {
                    break candidate;
                }
            };
            store.write_app_key(SLOT_KEY, &key_bytes).expect("can't store key");
            store.write_app_key(SLOT_DOMAIN, &[0u8; 32]).expect("can't store domain");
            store.write_app_key(SLOT_COUNT_A, &encode_count(0)).expect("can't store count");
            store.write_app_key(SLOT_COUNT_B, &encode_count(0)).expect("can't store count");
            let mut cfg = [0u8; 32];
            cfg[0] = DEFAULT_PORT;
            cfg[1] = DEFAULT_PIN;
            store.write_app_key(SLOT_CONFIG, &cfg).expect("can't store config");
            // written last: a half-finished first run starts over
            store.write_app_key(SLOT_MARK, MARK).expect("can't store marker");
        }
        let wrapper = Keystore::new_key(xns, WRAP_DOMAIN);
        let wrap_b = store.read_app_key(SLOT_WRAP_B).unwrap_or([0u8; 32]);
        let key_wrapped = wrap_b[8] == 1;
        let key_bytes: [u8; 32] = if key_wrapped {
            let mut wrapped = [0u8; 40];
            wrapped[..32].copy_from_slice(&store.read_app_key(SLOT_WRAP_A).expect("can't read wrapped key"));
            wrapped[32..].copy_from_slice(&wrap_b[..8]);
            let plain = wrapper.unwrap_key(&wrapped, 32).expect("this chip can no longer unwrap its device key");
            plain.as_slice().try_into().expect("unwrapped key has the wrong length")
        } else {
            store.read_app_key(SLOT_KEY).expect("can't read key")
        };
        let key = SigningKey::from_slice(&key_bytes).expect("stored key is invalid");
        let domain = store.read_app_key(SLOT_DOMAIN).expect("can't read domain");
        let a = store.read_app_key(SLOT_COUNT_A).ok().and_then(|s| decode_count(&s));
        let b = store.read_app_key(SLOT_COUNT_B).ok().and_then(|s| decode_count(&s));
        let total = a.unwrap_or(0).max(b.unwrap_or(0));
        let cfg = store.read_app_key(SLOT_CONFIG).expect("can't read config");
        let (port, pin) = if cfg[0] <= 5 && cfg[1] <= 15 { (cfg[0], cfg[1]) } else { (DEFAULT_PORT, DEFAULT_PIN) };
        let (out_port, out_pin) =
            if cfg[4] == 1 && cfg[2] <= 5 && cfg[3] <= 15 { (cfg[2], cfg[3]) } else { (DEFAULT_OUT_PORT, DEFAULT_OUT_PIN) };

        let public = key.verifying_key().to_encoded_point(false);
        let hash = Keccak256::digest(&public.as_bytes()[1..]);
        let mut address = [0u8; 20];
        address.copy_from_slice(&hash[12..]);
        let hardware_count = cfg[5] == 1;
        let mut me =
            Piggy { store, key, address, domain, total, port, pin, out_port, out_pin, hardware_count, wrapper, key_wrapped };
        if hardware_count {
            me.total = me.hw_total().expect("can't read the one-way counters");
        }
        me
    }

    pub fn sensor_pin(&self) -> (IoxPort, u8) { (port_from(self.port), self.pin) }

    pub fn reaction_pin(&self) -> (IoxPort, u8) { (port_from(self.out_port), self.out_pin) }

    fn hw_total(&self) -> Option<u64> {
        let mut sum = 0u64;
        for i in OWC_FIRST..OWC_FIRST + OWC_COUNT {
            sum += self.store.get_owc(i).ok()? as u64;
        }
        Some(sum)
    }

    /// Burn one count. Fills the chained counters in order.
    fn hw_inc(&self) -> bool {
        for i in OWC_FIRST..OWC_FIRST + OWC_COUNT {
            match self.store.get_owc(i) {
                Ok(v) if v < OWC_FULL => return unsafe { self.store.inc_owc(i) }.is_ok(),
                Ok(_) => continue,
                Err(_) => return false,
            }
        }
        false
    }

    pub fn key_wrapped(&self) -> bool { self.key_wrapped }

    /// Wrap and unwrap a throwaway value, to show the chip's key wrapping works before the
    /// real key is trusted to it. Changes nothing.
    fn key_wrap_test(&self) -> String {
        let probe = [0xA5u8; 32];
        match self.wrapper.wrap_key(&probe) {
            Ok(w) if w.len() == 40 => match self.wrapper.unwrap_key(&w, 32) {
                Ok(back) if back.as_slice() == probe => "PIGGY key test ok (wrapped to 40 bytes and back)".to_string(),
                Ok(_) => "PIGGY error key test: unwrapped value does not match".to_string(),
                Err(e) => format!("PIGGY error key test: unwrap failed ({})", e),
            },
            Ok(w) => format!("PIGGY error key test: wrapped length {} (expected 40)", w.len()),
            Err(e) => format!("PIGGY error key test: wrap failed ({})", e),
        }
    }

    /// Move the signing key into wrapped storage and erase the plain copy. The plain copy is
    /// only erased after the wrapped one has been read back from storage and unwrapped to the
    /// same key.
    fn wrap_key_now(&mut self) -> String {
        if self.key_wrapped {
            return "PIGGY key wrapped".to_string();
        }
        let plain = self.key.to_bytes();
        let wrapped = match self.wrapper.wrap_key(plain.as_slice()) {
            Ok(w) if w.len() == 40 => w,
            _ => return "PIGGY error the chip could not wrap the key; nothing was changed".to_string(),
        };
        let mut a = [0u8; 32];
        a.copy_from_slice(&wrapped[..32]);
        let mut b = [0u8; 32];
        b[..8].copy_from_slice(&wrapped[32..]);
        if self.store.write_app_key(SLOT_WRAP_A, &a).is_err() {
            return "PIGGY error could not store the wrapped key; nothing was changed".to_string();
        }
        // check what is really in storage before relying on it
        let mut stored = [0u8; 40];
        match self.store.read_app_key(SLOT_WRAP_A) {
            Ok(back) => stored[..32].copy_from_slice(&back),
            Err(_) => return "PIGGY error could not read the wrapped key back; nothing was changed".to_string(),
        }
        stored[32..].copy_from_slice(&b[..8]);
        match self.wrapper.unwrap_key(&stored, 32) {
            Ok(back) if back.as_slice() == plain.as_slice() => {}
            _ => return "PIGGY error the wrapped key did not unwrap correctly; nothing was changed".to_string(),
        }
        b[8] = 1; // the marker: from here on the wrapped copy is the one that is used
        if self.store.write_app_key(SLOT_WRAP_B, &b).is_err() {
            return "PIGGY error could not finish storing the wrapped key; the plain key is still in use".to_string();
        }
        self.key_wrapped = true;
        if self.store.write_app_key(SLOT_KEY, &[0u8; 32]).is_err() {
            return "PIGGY key wrapped (but the plain copy could not be erased)".to_string();
        }
        "PIGGY key wrapped".to_string()
    }

    pub fn counter_line(&self) -> String {
        let used = self.hw_total().map(|v| v.to_string()).unwrap_or_else(|| "?".to_string());
        format!(
            "PIGGY counter mode={} total={} hardware_used={} hardware_capacity={}",
            if self.hardware_count { "hardware" } else { "stored" },
            self.total,
            used,
            OWC_COUNT as u32 * OWC_FULL
        )
    }

    /// Switch to the one-way counters. Irreversible: the counts spent can never be recovered.
    fn enable_hardware_count(&mut self) -> String {
        if self.hardware_count {
            return self.counter_line();
        }
        let Some(mut hw) = self.hw_total() else {
            return "PIGGY error could not read the one-way counters".to_string();
        };
        if self.total > hw + OWC_MAX_CATCH_UP {
            return format!("PIGGY error this pig has counted {} coins; catching the hardware counter up from {} would burn too much of it", self.total, hw);
        }
        // the hardware count must never be below a total this pig has already signed
        while hw < self.total {
            if !self.hw_inc() {
                return "PIGGY error a one-way counter refused to increment".to_string();
            }
            hw += 1;
        }
        if !self.save_config(None, None, true) {
            return "PIGGY error could not save the setting".to_string();
        }
        self.hardware_count = true;
        self.total = hw;
        self.counter_line()
    }

    fn save_pins(&mut self, sensor: Option<(u8, u8)>, out: Option<(u8, u8)>) -> bool {
        let hw = self.hardware_count;
        self.save_config(sensor, out, hw)
    }

    fn save_config(&mut self, sensor: Option<(u8, u8)>, out: Option<(u8, u8)>, hardware: bool) -> bool {
        let (port, pin) = sensor.unwrap_or((self.port, self.pin));
        let (out_port, out_pin) = out.unwrap_or((self.out_port, self.out_pin));
        if (port, pin) == (out_port, out_pin) {
            return false;
        }
        let mut cfg = [0u8; 32];
        cfg[..6].copy_from_slice(&[port, pin, out_port, out_pin, 1, hardware as u8]);
        self.store.write_app_key(SLOT_CONFIG, &cfg).is_ok()
    }

    /// One coin fell. Persist the new total first, then sign it.
    pub fn coin(&mut self) -> String {
        if self.hardware_count {
            if !self.hw_inc() {
                return "PIGGY error the one-way counter is used up or failed".to_string();
            }
            match self.hw_total() {
                Some(t) => self.total = t,
                None => return "PIGGY error could not read the one-way counters".to_string(),
            }
            return self.coins_line();
        }
        let next = self.total + 1;
        let a = self.store.read_app_key(SLOT_COUNT_A).ok().and_then(|s| decode_count(&s));
        let b = self.store.read_app_key(SLOT_COUNT_B).ok().and_then(|s| decode_count(&s));
        // overwrite the older (or damaged) copy, keep the newer one intact
        let slot = match (a, b) {
            (Some(a), Some(b)) if a <= b => SLOT_COUNT_A,
            (Some(_), Some(_)) => SLOT_COUNT_B,
            (None, _) => SLOT_COUNT_A,
            (_, None) => SLOT_COUNT_B,
        };
        if self.store.write_app_key(slot, &encode_count(next)).is_err() {
            return "PIGGY error could not save the coin count".to_string();
        }
        self.total = next;
        self.coins_line()
    }

    pub fn id_line(&self) -> String {
        format!("PIGGY id addr=0x{} total={} domain=0x{}", hex::encode(self.address), self.total, hex::encode(self.domain))
    }

    pub fn coins_line(&self) -> String {
        let mut h = Keccak256::new();
        h.update(self.domain);
        h.update(b"coins");
        h.update(self.total.to_be_bytes());
        // addr is included so a radio board that only ever hears this line knows whose coins they are
        format!("PIGGY coins total={} sig=0x{} addr=0x{}", self.total, self.sign(&h.finalize()), hex::encode(self.address))
    }

    pub fn command(&mut self, line: &str) -> Option<String> {
        let mut parts = line.split_whitespace();
        if parts.next() != Some("piggy") {
            return None;
        }
        Some(match (parts.next(), parts.next(), parts.next()) {
            (Some("id"), None, _) => self.id_line(),
            (Some("coins"), None, _) => self.coins_line(),
            (Some("drop"), None, _) => self.coin(),
            (Some("key"), None, _) => format!("PIGGY key {}", if self.key_wrapped { "wrapped" } else { "plain" }),
            (Some("key"), Some("test"), None) => self.key_wrap_test(),
            (Some("key"), Some("wrap"), Some(word)) if word == WRAP_CONFIRM => self.wrap_key_now(),
            (Some("key"), Some("wrap"), _) => format!(
                "PIGGY error this erases the plain copy of the key; afterwards only this chip can recover it. To go ahead: piggy key wrap {}",
                WRAP_CONFIRM
            ),
            (Some("counter"), None, _) => self.counter_line(),
            (Some("counter"), Some("hardware"), Some(word)) if word == HARDWARE_CONFIRM => self.enable_hardware_count(),
            (Some("counter"), Some("hardware"), _) => format!(
                "PIGGY error this permanently uses up one-way counters on the chip and cannot be undone. To go ahead: piggy counter hardware {}",
                HARDWARE_CONFIRM
            ),
            (Some("domain"), Some(arg), None) => match parse_hex::<32>(arg) {
                Some(d) if self.store.write_app_key(SLOT_DOMAIN, &d).is_ok() => {
                    self.domain = d;
                    "PIGGY domain ok".to_string()
                }
                Some(_) => "PIGGY error could not save the domain".to_string(),
                None => "PIGGY error domain must be 64 hex characters".to_string(),
            },
            (Some("adopt"), Some(arg), None) => match parse_hex::<20>(arg) {
                Some(owner) => {
                    let mut h = Keccak256::new();
                    h.update(self.domain);
                    h.update(b"adopt");
                    h.update(owner);
                    h.update(self.total.to_be_bytes());
                    format!(
                        "PIGGY adopt owner=0x{} total={} sig=0x{}",
                        hex::encode(owner),
                        self.total,
                        self.sign(&h.finalize())
                    )
                }
                None => "PIGGY error owner must be 40 hex characters".to_string(),
            },
            (Some(which @ ("pin" | "out")), Some(port), Some(pin)) => {
                let port_idx = ["PA", "PB", "PC", "PD", "PE", "PF"].iter().position(|p| p.eq_ignore_ascii_case(port));
                match (port_idx, pin.parse::<u8>()) {
                    (Some(p), Ok(n)) if n <= 15 => {
                        let choice = Some((p as u8, n));
                        let saved = if which == "pin" { self.save_pins(choice, None) } else { self.save_pins(None, choice) };
                        if saved {
                            format!("PIGGY {} ok port={} pin={} (restart the board to apply)", which, port.to_uppercase(), n)
                        } else {
                            "PIGGY error could not save (the coin pin and the output pin must differ)".to_string()
                        }
                    }
                    _ => "PIGGY error usage: piggy pin|out <PA..PF> <0-15>".to_string(),
                }
            }
            _ => "PIGGY error commands: id | hw | selftest | key [test] | counter | coins | drop | oink [n] | domain <hex> | adopt <hex> | pin|out <port> <n> | reboot".to_string(),
        })
    }

    /// 65-byte r || s || v, v = 27/28, low-s. The format `ecrecover` expects.
    fn sign(&self, digest: &[u8]) -> String {
        let (sig, recid) = self.key.sign_prehash_recoverable(digest).expect("signing failed");
        let mut out = [0u8; 65];
        out[..64].copy_from_slice(&sig.to_bytes());
        out[64] = 27 + recid.to_byte();
        hex::encode(out)
    }
}

fn encode_count(total: u64) -> [u8; 32] {
    let mut s = [0u8; 32];
    s[..8].copy_from_slice(&total.to_le_bytes());
    s[8..16].copy_from_slice(&(!total).to_le_bytes());
    s
}

fn decode_count(s: &[u8; 32]) -> Option<u64> {
    let total = u64::from_le_bytes(s[..8].try_into().unwrap());
    let check = u64::from_le_bytes(s[8..16].try_into().unwrap());
    if check == !total { Some(total) } else { None }
}

fn parse_hex<const N: usize>(s: &str) -> Option<[u8; N]> {
    let s = s.strip_prefix("0x").unwrap_or(s);
    let mut out = [0u8; N];
    if s.len() != N * 2 || hex::decode_to_slice(s, &mut out).is_err() { None } else { Some(out) }
}

fn port_from(i: u8) -> IoxPort {
    match i {
        0 => IoxPort::PA,
        1 => IoxPort::PB,
        2 => IoxPort::PC,
        3 => IoxPort::PD,
        4 => IoxPort::PE,
        _ => IoxPort::PF,
    }
}
