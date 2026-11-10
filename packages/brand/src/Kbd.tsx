import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';

import styles from './Kbd.module.css';

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className={styles.kbd}>{children}</kbd>;
}

// False on the server and until mounted, so server and client markup match.
export function useIsMac(): boolean {
  const [mac, setMac] = useState(false);
  useEffect(() => {
    const platform = typeof navigator === 'undefined' ? '' : navigator.platform;
    setMac(/mac|iphone|ipad/i.test(platform));
  }, []);
  return mac;
}

// keys use "Mod" for the main modifier: shown as Cmd on a Mac and Ctrl elsewhere.
// "Cmd" and "Ctrl" written out are shown as given on the matching platform.
export function KbdCombo({ keys }: { keys: readonly string[] }) {
  const mac = useIsMac();
  const label = (key: string) => (key === 'Mod' || key === 'Cmd' || key === 'Ctrl' ? (mac ? 'Cmd' : 'Ctrl') : key);
  return (
    <span className={styles.combo}>
      {keys.map((key, index) => (
        <Kbd key={`${key}-${index}`}>{label(key)}</Kbd>
      ))}
    </span>
  );
}
