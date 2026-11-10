'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { Dialog } from '@bc/brand';

import { API_MOCK_MODE } from '../../lib/api.ts';
import { usePreferences } from '../../lib/preferences.ts';
import { TourArt } from './TourArt.tsx';
import styles from './Tour.module.css';

const REPLAY_EVENT = 'bc:replay-tour';

// Test-only escape hatch: Playwright's shared storageState sets this key so
// the tour does not cover screens other specs are testing. tour.spec.ts runs
// with an empty storageState so the tour still shows there.
const TOUR_SUPPRESS_KEY = 'bc.tour.suppress';

const SCENES = [
  {
    headline: 'Bring your file in',
    sentence: 'Drop in a spreadsheet or export from your old tool. Nothing is changed yet.',
  },
  {
    headline: 'We show what we found',
    sentence: 'Each column is matched to a field, with how sure we are. You can change any match.',
  },
  {
    headline: 'You check it and approve it',
    sentence: 'See the counts and any problems first. Nothing is saved until you say yes.',
  },
  {
    headline: 'Your records appear, with their source',
    sentence: 'Contacts and companies show up linked, and each one shows which file row it came from.',
  },
  {
    headline: 'You can always undo',
    sentence: 'Imports and edits can be undone, and every change is kept in the activity log.',
  },
] as const;

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(
    () =>
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return;
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
}

function tourSuppressed(): boolean {
  if (!API_MOCK_MODE) return false;
  try {
    return window.localStorage.getItem(TOUR_SUPPRESS_KEY) === '1';
  } catch {
    return false;
  }
}

export function Tour() {
  const pathname = usePathname();
  const router = useRouter();
  const { status, prefs, setTourSeen } = usePreferences();
  const reducedMotion = usePrefersReducedMotion();
  const [suppress, setSuppress] = useState(false);
  const [replayOpen, setReplayOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const markedSeen = useRef(false);

  useEffect(() => {
    setSuppress(tourSuppressed());
  }, []);

  const unseen = status === 'ready' && prefs !== null && prefs.tour_seen_at === null;
  const onKit = pathname.startsWith('/kit');
  const open = !suppress && !onKit && (unseen || replayOpen);

  useEffect(() => {
    const onReplay = () => setReplayOpen(true);
    window.addEventListener(REPLAY_EVENT, onReplay);
    return () => window.removeEventListener(REPLAY_EVENT, onReplay);
  }, []);

  useEffect(() => {
    if (open) {
      setIndex(0);
      markedSeen.current = false;
    }
  }, [open]);

  const markSeen = useCallback(() => {
    if (markedSeen.current) return;
    markedSeen.current = true;
    setTourSeen(true);
  }, [setTourSeen]);

  const close = useCallback(() => {
    setReplayOpen(false);
    markSeen();
  }, [markSeen]);

  const next = useCallback(() => {
    setIndex((current) => Math.min(current + 1, SCENES.length - 1));
  }, []);
  const back = useCallback(() => {
    setIndex((current) => Math.max(current - 1, 0));
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        setIndex((current) => Math.max(current - 1, 0));
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        setIndex((current) => Math.min(current + 1, SCENES.length - 1));
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open]);

  const scene = SCENES[Math.min(index, SCENES.length - 1)] ?? SCENES[0];
  const last = index === SCENES.length - 1;

  const choose = (href: string) => {
    close();
    router.push(href);
  };

  const navButtons = last ? (
    <>
      <button type="button" className="bc-button bc-button-secondary" onClick={back} disabled={index === 0}>
        Back
      </button>
      <button type="button" className={styles.ghost} onClick={close}>
        Skip
      </button>
      <button type="button" className="bc-button" onClick={() => choose('/')}>
        Import a file
      </button>
      <button type="button" className="bc-button bc-button-secondary" onClick={() => choose('/workspace')}>
        Try the demo workspace
      </button>
      <button type="button" className="bc-button bc-button-secondary" onClick={close}>
        Start empty
      </button>
    </>
  ) : (
    <>
      <button type="button" className="bc-button bc-button-secondary" onClick={back} disabled={index === 0}>
        Back
      </button>
      <button type="button" className={styles.ghost} onClick={close}>
        Skip
      </button>
      <button type="button" className="bc-button" data-autofocus onClick={next}>
        Next
      </button>
    </>
  );

  return (
    <Dialog
      open={open}
      onClose={close}
      title={scene.headline}
      description={scene.sentence}
      footer={navButtons}
      size="md"
    >
      <div className={styles.scene} data-motion={reducedMotion ? 'still' : 'animate'}>
        <p className={styles.stepText}>
          Step {index + 1} of {SCENES.length}
        </p>
        <div className={styles.artFrame}>
          <TourArt scene={index} animated={!reducedMotion} />
        </div>
        <div className={styles.dots} role="group" aria-label="Tour progress">
          {SCENES.map((item, dotIndex) => (
            <button
              key={item.headline}
              type="button"
              className={styles.dot}
              aria-label={`Step ${dotIndex + 1} of ${SCENES.length}`}
              aria-current={dotIndex === index ? 'step' : undefined}
              onClick={() => setIndex(dotIndex)}
            >
              <span className={styles.dotMark} aria-hidden="true" />
            </button>
          ))}
        </div>
        <p className={styles.srOnly} aria-live="polite">
          Step {index + 1} of {SCENES.length}: {scene.headline}
        </p>
      </div>
    </Dialog>
  );
}
