# ClearCall — Private Android Video Call APK

Private, 100% libreng Android video call app na may:
- **18 Real-Time GPU Filters** (Portrait, Cinematic, Low-Light, Moody) + strength slider
- **Auto-Enhance ON/OFF** (shadow lift para sa madilim na kwarto + clarity sharpening)
- **Pro Noise Cancellation ON/OFF** (WebRTC DSP + WebAudio High-Pass + Adaptive Noise Gate kontra electric fan at ingay)
- **Weak Signal (Sharp 15fps) & Audio-Only Mode** para malinaw pa rin kahit mahina ang data
- **Private Room Code + Passcode** (1-on-1 o hanggang 4-person group call)

---

## Paraan 1: Pinakamadali — Kunin ang `.apk` gamit ang GitHub (Walang install sa PC)

1. Gumawa ng bagong **Private Repository** sa [GitHub](https://github.com/new) (hal. `clearcall-app`).
2. I-extract ang `.zip` na ito at i-upload lahat ng files sa repository (kasama ang `.github/workflows/build-apk.yml`).
3. Pumunta sa **Actions** tab ng GitHub repo mo → piliin ang **Build ClearCall APK** → pindutin ang **Run workflow**.
4. Maghintay ng ~2–3 minuto. Kapag berde na (Success), buksan ang run at i-download ang **`ClearCall-Private-APK`** sa ibaba (**Artifacts**).
5. I-extract ang `.apk` at ipasa sa mga Android phone na gagamit (i-enable ang *Install unknown apps*).

---

## Paraan 2: Build sa Android Studio (Local PC)

1. I-extract ang `.zip` folder at buksan sa **Android Studio**.
2. Hayaang matapos ang Gradle Sync (JDK 17).
3. Sa top menu, pindutin ang **Build → Build Bundle(s) / APK(s) → Build APK(s)**.
4. Makikita ang file sa: `app/build/outputs/apk/debug/app-debug.apk`.

---

## Optional: Libreng TURN Server (Kung mahigpit ang Mobile Data NAT)

Gumagana ang app agad out-of-the-box sa Wi-Fi at karamihan ng mobile data. Kung sakaling hindi mag-connect ang dalawang naka-mobile data (Globe/Smart/DITO) sa isa't isa:
1. Gumawa ng libreng account sa **Metered.ca Open Relay** (may libreng 50GB/month TURN).
2. Buksan ang **ClearCall app → TURN / Signal Settings** at i-paste ang TURN URL, Username, at Credential.
