import { useEffect, useState } from 'react';

/**
 * Battery Status API. Chrome/Android has it; iOS Safari does not, so the camera
 * screen shows static power advice when `supported` is false rather than
 * pretending to know.
 */

interface BatteryManagerLike extends EventTarget {
  level: number;
  charging: boolean;
}

export interface BatteryInfo {
  supported: boolean;
  pct: number | null;
  charging: boolean | null;
}

export function useBattery(): BatteryInfo {
  const [info, setInfo] = useState<BatteryInfo>({ supported: false, pct: null, charging: null });

  useEffect(() => {
    const nav = navigator as Navigator & { getBattery?: () => Promise<BatteryManagerLike> };
    if (!nav.getBattery) return;

    let battery: BatteryManagerLike | null = null;
    let cancelled = false;

    const read = () => {
      if (!battery || cancelled) return;
      setInfo({
        supported: true,
        pct: Math.round(battery.level * 100),
        charging: battery.charging,
      });
    };

    void nav
      .getBattery()
      .then((b) => {
        if (cancelled) return;
        battery = b;
        read();
        b.addEventListener('levelchange', read);
        b.addEventListener('chargingchange', read);
      })
      .catch(() => undefined);

    return () => {
      cancelled = true;
      battery?.removeEventListener('levelchange', read);
      battery?.removeEventListener('chargingchange', read);
    };
  }, []);

  return info;
}

/** Shown on the camera screen; a phone recording two 1080p streams runs hot. */
export const BATTERY_TIPS = [
  'Plug the phone into a power bank. Two 1080p encoders will drain a full battery in roughly 90 minutes.',
  'Turn the screen brightness down to about 25%. The screen has to stay on, but it does not have to be bright.',
  'Switch on Airplane mode, then re-enable Wi-Fi only. Cellular radios hunting for signal in a gym waste a lot of power.',
  'Close every other app, especially the camera app and anything playing video.',
  'Keep the phone out of direct sun. A hot phone throttles its video encoder and the clips get choppy.',
] as const;
