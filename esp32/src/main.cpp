// Piggy bank radio, step 1: prove the board, the buzzer pin and the link pin work.
//
//   GPIO4  (D4)   active buzzer +   (buzzer - to GND)
//   GPIO16 (RX2)  serial data from the Dabao
//   GPIO2         the board's own blue LED
//
// Serial commands over USB (115200 baud): "beep", "beep3", "status".
#include <Arduino.h>

const int BUZZER = 4;
const int LED = 2;
const int LINK_RX = 16;

volatile uint32_t edges = 0;
void IRAM_ATTR onEdge() { edges++; }

void beep(int times, int onMs = 90, int gapMs = 110) {
  for (int i = 0; i < times; i++) {
    digitalWrite(BUZZER, HIGH);
    digitalWrite(LED, HIGH);
    delay(onMs);
    digitalWrite(BUZZER, LOW);
    digitalWrite(LED, LOW);
    if (i + 1 < times) delay(gapMs);
  }
}

void setup() {
  pinMode(BUZZER, OUTPUT);
  pinMode(LED, OUTPUT);
  digitalWrite(BUZZER, LOW);
  Serial.begin(115200);
  pinMode(LINK_RX, INPUT_PULLUP);                 // quiet when the Dabao is not connected
  Serial2.begin(115200, SERIAL_8N1, LINK_RX, -1); // receive only. Must come after pinMode:
                                                  // setting the pin mode later can detach it from the UART.
  delay(300);
  Serial.printf("\nPIGGY-ESP32 hello chip=%s rev=%d mac=%012llx\n", ESP.getChipModel(), ESP.getChipRevision(), ESP.getEfuseMac());
  beep(2);
}

String usbLine, linkLine;
unsigned long linkBytes = 0;

void loop() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') {
      usbLine.trim();
      if (usbLine == "beep") { beep(1); Serial.println("PIGGY-ESP32 beep ok"); }
      else if (usbLine == "beep3") { beep(3); Serial.println("PIGGY-ESP32 beep ok"); }
      else if (usbLine == "probe") {
        // Is anything driving the link wire? With our pull-up off and a weak pull-down on, a
        // connected Dabao (which idles the line high) still reads 1; a loose wire reads 0.
        Serial2.end();
        pinMode(LINK_RX, INPUT_PULLDOWN);
        delay(20);
        int highs = 0, changes = 0, last = digitalRead(LINK_RX);
        unsigned long until = millis() + 3000;
        unsigned long samples = 0;
        while (millis() < until) {
          int v = digitalRead(LINK_RX);
          highs += v; samples++;
          if (v != last) { changes++; last = v; }
        }
        Serial.printf("PIGGY-ESP32 probe high_pct=%lu changes=%d samples=%lu\n", samples ? (100UL * highs) / samples : 0, changes, samples);
        pinMode(LINK_RX, INPUT_PULLUP);
        Serial2.begin(115200, SERIAL_8N1, LINK_RX, -1);
      }
      else if (usbLine == "watch") {
        // Count raw voltage changes on the link pin for 6 s, with no pull and no UART involved.
        Serial2.end();
        pinMode(LINK_RX, INPUT);
        edges = 0;
        attachInterrupt(digitalPinToInterrupt(LINK_RX), onEdge, CHANGE);
        for (int i = 0; i < 6; i++) {
          delay(1000);
          Serial.printf("PIGGY-ESP32 watch second=%d level=%d edges=%lu\n", i + 1, digitalRead(LINK_RX), (unsigned long)edges);
        }
        detachInterrupt(digitalPinToInterrupt(LINK_RX));
        pinMode(LINK_RX, INPUT_PULLUP);
        Serial2.begin(115200, SERIAL_8N1, LINK_RX, -1);
      }
      else if (usbLine == "wirecheck") {
        // For 5 minutes the blue LED shows the link wire directly: lit = the Dabao's idle-high
        // signal is arriving. One beep each time it arrives. No serial decoding involved.
        Serial2.end();
        pinMode(LINK_RX, INPUT_PULLDOWN);
        Serial.println("PIGGY-ESP32 wirecheck started");
        bool was = false;
        int steady = 0;
        unsigned long until = millis() + 300000UL;
        while (millis() < until) {
          bool high = digitalRead(LINK_RX);
          digitalWrite(LED, high);
          steady = (high == was) ? min(steady + 1, 1000) : 0;
          if (high && !was) { Serial.println("PIGGY-ESP32 wirecheck connected"); digitalWrite(BUZZER, HIGH); delay(60); digitalWrite(BUZZER, LOW); }
          if (!high && was) Serial.println("PIGGY-ESP32 wirecheck lost");
          was = high;
          delay(50);
        }
        pinMode(LINK_RX, INPUT_PULLUP);
        Serial2.begin(115200, SERIAL_8N1, LINK_RX, -1);
      }
      else if (usbLine == "status") Serial.printf("PIGGY-ESP32 status link_bytes=%lu uptime_s=%lu\n", linkBytes, millis() / 1000);
      usbLine = "";
    } else if (usbLine.length() < 80) usbLine += c;
  }
  // Echo whatever the Dabao sends, so the link can be checked before anything is built on it.
  while (Serial2.available()) {
    char c = Serial2.read();
    linkBytes++;
    if (c == '\n') {
      Serial.printf("PIGGY-ESP32 link: %s\n", linkLine.c_str());
      if (linkLine.startsWith("PIGGY coins ")) beep(1);                      // a coin went in
      else if (linkLine.startsWith("PIGGY oink ")) beep(constrain(linkLine.substring(11).toInt(), 1, 6));
      linkLine = "";
    }
    else if (c != '\r' && linkLine.length() < 300) linkLine += c;
  }
}
