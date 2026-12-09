// Copy this file to secrets.h (which git ignores) and fill it in.
#pragma once

// 2.4 GHz Wi-Fi only: the ESP32 cannot join 5 GHz networks.
#define WIFI_SSID "your network name"
#define WIFI_PASS "your network password"

// Where signed coins are posted. Set by the relay deployment.
#define RELAY_URL "https://example.vercel.app/api/relay"
