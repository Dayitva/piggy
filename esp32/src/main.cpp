// Piggy bank radio: an ESP32 next to the Dabao.
//
// The Dabao has no radio. It repeats everything it says on a one-wire serial link, and this
// board listens. When it hears a signed coin total it posts it to the relay over Wi-Fi, then
// shows how the purchase went. It never sees the Dabao's key, only signed messages, so it
// cannot invent a coin.
//
//   GPIO16 (RX2)  serial data from the Dabao's PB2 (115200 baud)
//   GPIO4  (D4)   active buzzer +
//   GPIO18 (D18)  green LED through a resistor: bought
//   GPIO19 (D19)  red LED through a resistor: not bought / saved for later
//   GPIO21 (D21)  optional "ready" LED through a resistor (the board's blue LED shows the same):
//                 on = Dabao alive, link wire connected, Wi-Fi up. Slow blink = no Wi-Fi.
//                 Off = the Dabao is not running or the link wire is loose.
//
// USB serial commands (115200 baud): status, beep, beep3, green, red, wirecheck, watch.
#include <Arduino.h>
#include <HTTPClient.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <driver/gpio.h>
#include "secrets.h"

const int BUZZER = 4, LED = 2, GREEN = 18, RED = 19, READY = 21, LINK_RX = 16;
const unsigned long LIGHT_MS = 1500, RETRY_MS = 15000;

// ---- lights and sound, timed without blocking
unsigned long greenUntil = 0, redUntil = 0;
void showGreen() { greenUntil = millis() + LIGHT_MS; redUntil = 0; }
void showRed() { redUntil = millis() + LIGHT_MS; greenUntil = 0; }
void updateLights() {
  unsigned long now = millis();
  digitalWrite(GREEN, now < greenUntil);
  digitalWrite(RED, now < redUntil);
}
void beep(int times, int onMs = 90, int gapMs = 110) {
  for (int i = 0; i < times; i++) {
    digitalWrite(BUZZER, HIGH);
    delay(onMs);
    digitalWrite(BUZZER, LOW);
    if (i + 1 < times) delay(gapMs);
  }
}
void blinkRedTwice() { // "counted and saved, not bought yet"
  for (int i = 0; i < 2; i++) { digitalWrite(RED, HIGH); delay(150); digitalWrite(RED, LOW); delay(150); }
}

// ---- the newest signed total we have heard and not yet seen settled
String pendingDevice, pendingSig;
uint64_t pendingTotal = 0, settledTotal = 0;
unsigned long nextTry = 0;
String lastResult = "none";
bool wifiConfigured() { return String(WIFI_SSID) != "your network name"; }

String field(const String& line, const char* key) { // value of " key=value" in a link line
  int at = line.indexOf(String(" ") + key + "=");
  if (at < 0) return "";
  int from = at + strlen(key) + 2, to = line.indexOf(' ', from);
  return line.substring(from, to < 0 ? line.length() : to);
}

uint16_t crc16(const String& data) { // CRC-16/CCITT-FALSE, the same as on the Dabao
  uint16_t crc = 0xFFFF;
  for (size_t i = 0; i < data.length(); i++) {
    crc ^= (uint16_t)(uint8_t)data[i] << 8;
    for (int b = 0; b < 8; b++) crc = (crc & 0x8000) ? (crc << 1) ^ 0x1021 : crc << 1;
  }
  return crc;
}

unsigned long goodLines = 0, badLines = 0;
bool heardCoins = false; // the first total heard after start-up is not a new coin

void onLinkLine(const String& framed) {
  // Every line ends " ~xxxx", a checksum of what came before. Anything else was damaged on the
  // wire and is dropped: the Dabao repeats its latest total, so nothing is lost.
  int at = framed.lastIndexOf(" ~");
  String line = at < 0 ? String("") : framed.substring(0, at);
  if (at < 0 || framed.length() != (unsigned)at + 6 || strtoul(framed.substring(at + 2).c_str(), nullptr, 16) != crc16(line)) {
    badLines++;
    return;
  }
  goodLines++;
  if (line.startsWith("PIGGY coins ")) {
    uint64_t total = strtoull(field(line, "total").c_str(), nullptr, 10);
    String sig = field(line, "sig"), addr = field(line, "addr");
    if (total > pendingTotal && total > settledTotal && sig.length() == 132 && addr.length() == 42) {
      Serial.printf("PIGGY-ESP32 link: %s\n", line.c_str());
      if (heardCoins) beep(1); // a new coin went in
      pendingTotal = total; pendingSig = sig; pendingDevice = addr;
      nextTry = 0; // post it right away
    }
    heardCoins = true;
    return;
  }
  Serial.printf("PIGGY-ESP32 link: %s\n", line.c_str());
  if (line == "PIGGY light green") showGreen(); // the laptop relay reporting a purchase
  else if (line == "PIGGY light red") showRed();
  else if (line.startsWith("PIGGY oink ")) { showGreen(); updateLights(); beep(constrain(line.substring(11).toInt(), 1, 6)); }
}

// Post the newest total to the relay. Totals are cumulative, so only the newest ever matters.
void postPending() {
  if (pendingTotal <= settledTotal || millis() < nextTry) return;
  if (!wifiConfigured() || WiFi.status() != WL_CONNECTED) {
    if (wifiConfigured()) { lastResult = "no wifi"; blinkRedTwice(); }
    nextTry = millis() + RETRY_MS;
    return;
  }
  uint64_t total = pendingTotal;
  digitalWrite(READY, LOW);
  String body = "{\"device\":\"" + pendingDevice + "\",\"total\":\"" + String((unsigned long long)total) + "\",\"sig\":\"" + pendingSig + "\"}";
  WiFiClientSecure tls;
  tls.setInsecure(); // no certificate check: a forged reply could only show the wrong light.
                     // It cannot cause a purchase, which needs the chip's signature on chain.
  HTTPClient http;
  http.setTimeout(50000);
  int code = -1;
  String reply;
  if (http.begin(tls, RELAY_URL)) {
    http.addHeader("content-type", "application/json");
    code = http.POST(body);
    if (code > 0) reply = http.getString();
    http.end();
  }
  Serial.printf("PIGGY-ESP32 relay total=%llu http=%d reply=%s\n", (unsigned long long)total, code, reply.substring(0, 160).c_str());

  if (code == 200 && reply.indexOf("\"ok\":true") >= 0) {
    settledTotal = total;
    if (reply.indexOf("\"already\":true") >= 0) lastResult = "already bought"; // someone else relayed it first
    else { lastResult = "bought"; showGreen(); }
  } else if (code == 200 && reply.indexOf("\"ok\":false") >= 0) {
    // The chain said no (out of budget, paused...). The coin stays owed; ask again later.
    lastResult = "not bought: " + reply.substring(0, 80);
    showRed();
    nextTry = millis() + 4 * RETRY_MS;
  } else {
    lastResult = "relay unreachable (http " + String(code) + ")";
    blinkRedTwice();
    nextTry = millis() + RETRY_MS;
  }
}

// ---- wiring checks kept from bring-up
volatile uint32_t edges = 0;
void IRAM_ATTR onEdge() { edges++; }
void linkBegin() {
  Serial2.setRxBufferSize(2048);  // room for several coin lines while a relay call is in flight
  Serial2.begin(115200, SERIAL_8N1, LINK_RX, -1);
  // A weak pull-DOWN on the link pin (set through the driver, so the UART stays attached). The
  // Dabao drives the line high whenever it is idle, so a line that reads low for long means
  // the Dabao is not running or the wire has come off.
  gpio_set_pull_mode((gpio_num_t)LINK_RX, GPIO_PULLDOWN_ONLY);
}

// ---- is the Dabao there? Sample the link line; while connected it is high almost always.
bool linkOk = false;
unsigned long windowStart = 0;
unsigned int highs = 0, samples = 0;
void watchLink() {
  highs += digitalRead(LINK_RX);
  samples++;
  if (millis() - windowStart < 400) return;
  bool enough = samples >= 50; // a window with few samples (the loop was busy) proves nothing
  bool ok = highs * 2 > samples;
  windowStart = millis(); highs = 0; samples = 0;
  if (!enough) return;
  // going down needs two bad windows in a row, so one odd reading is not an alarm
  static int badWindows = 0;
  badWindows = ok ? 0 : badWindows + 1;
  if (!ok && badWindows < 2) return;
  if (ok == linkOk) return;
  linkOk = ok;
  Serial.printf("PIGGY-ESP32 link %s\n", ok ? "up" : "DOWN (Dabao not running, or the wire to PB2 is loose)");
  if (ok) beep(1, 60); else beep(1, 500); // short = back, long = lost
}
void showReady() {
  bool wifi = WiFi.status() == WL_CONNECTED;
  bool on = linkOk && (wifi || (millis() / 600) % 2 == 0); // slow blink without Wi-Fi
  digitalWrite(READY, on);
  digitalWrite(LED, on);
}
void wireCheck() { // blue LED mirrors the link wire for 5 minutes
  Serial2.end();
  pinMode(LINK_RX, INPUT_PULLDOWN);
  Serial.println("PIGGY-ESP32 wirecheck started");
  bool was = false;
  unsigned long until = millis() + 300000UL;
  while (millis() < until) {
    bool high = digitalRead(LINK_RX);
    digitalWrite(LED, high);
    if (high && !was) { Serial.println("PIGGY-ESP32 wirecheck connected"); beep(1, 60); }
    if (!high && was) Serial.println("PIGGY-ESP32 wirecheck lost");
    was = high;
    delay(50);
  }
  linkBegin();
}
void watch() { // raw voltage changes on the link pin for 6 s
  Serial2.end();
  pinMode(LINK_RX, INPUT);
  edges = 0;
  attachInterrupt(digitalPinToInterrupt(LINK_RX), onEdge, CHANGE);
  for (int i = 0; i < 6; i++) {
    delay(1000);
    Serial.printf("PIGGY-ESP32 watch second=%d level=%d edges=%lu\n", i + 1, digitalRead(LINK_RX), (unsigned long)edges);
  }
  detachInterrupt(digitalPinToInterrupt(LINK_RX));
  linkBegin();
}

void printStatus() {
  Serial.printf("PIGGY-ESP32 status link=%s lines_ok=%lu lines_damaged=%lu wifi=%s ip=%s rssi=%d heard_total=%llu settled_total=%llu last=%s uptime_s=%lu\n",
    linkOk ? "up" : "down", goodLines, badLines, !wifiConfigured() ? "not-set" : WiFi.status() == WL_CONNECTED ? "connected" : "connecting",
    WiFi.localIP().toString().c_str(), WiFi.RSSI(), (unsigned long long)pendingTotal, (unsigned long long)settledTotal,
    lastResult.c_str(), millis() / 1000);
}

void setup() {
  for (int pin : {BUZZER, LED, GREEN, RED, READY}) { pinMode(pin, OUTPUT); digitalWrite(pin, LOW); }
  Serial.begin(115200);
  linkBegin();
  delay(300);
  Serial.printf("\nPIGGY-ESP32 hello chip=%s mac=%012llx\n", ESP.getChipModel(), ESP.getEfuseMac());
  // lamp test, then two beeps
  digitalWrite(GREEN, HIGH); delay(250); digitalWrite(GREEN, LOW);
  digitalWrite(RED, HIGH); delay(250); digitalWrite(RED, LOW);
  digitalWrite(READY, HIGH); delay(250); digitalWrite(READY, LOW);
  beep(2);
  if (wifiConfigured()) {
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
  } else Serial.println("PIGGY-ESP32 wifi not set: fill in src/secrets.h");
}

String usbLine, linkLine;
bool wasConnected = false;

void loop() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      usbLine.trim();
      if (usbLine == "beep") beep(1);
      else if (usbLine == "beep3") beep(3);
      else if (usbLine == "green") showGreen();
      else if (usbLine == "red") showRed();
      else if (usbLine == "wirecheck") wireCheck();
      else if (usbLine == "watch") watch();
      else if (usbLine == "status") printStatus();
      usbLine = "";
    } else if (usbLine.length() < 80) usbLine += c;
  }
  while (Serial2.available()) {
    char c = Serial2.read();
    if (c == '\n') { onLinkLine(linkLine); linkLine = ""; }
    else if (c != '\r' && linkLine.length() < 400) linkLine += c;
  }
  bool connected = WiFi.status() == WL_CONNECTED;
  if (connected != wasConnected) {
    wasConnected = connected;
    Serial.printf("PIGGY-ESP32 wifi %s %s\n", connected ? "connected" : "lost", connected ? WiFi.localIP().toString().c_str() : "");
    if (connected) nextTry = 0; // send anything that was saved while offline
  }
  watchLink();
  postPending();
  updateLights();
  showReady();
}
