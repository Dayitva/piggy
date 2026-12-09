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
  Serial2.begin(115200, SERIAL_8N1, LINK_RX, -1); // receive only
  pinMode(LINK_RX, INPUT_PULLUP);                 // quiet when the Dabao is not connected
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
