import { createContext, useContext, useLayoutEffect, useRef } from "react";

/** What a section offers, by its name. */
export interface Offer {
  label: string;
  run(): void;
}
export const Offered = createContext<(offer?: Offer) => void>(() => {});
/** The section drawn in the window offers this on the window's top line. */
export function useOffer(label: string, run: () => void) {
  const offer = useContext(Offered);
  const latest = useRef(run);
  latest.current = run;
  // Before anything is painted, so a section and what it offers change as one.
  useLayoutEffect(() => {
    offer({ label, run: () => latest.current() });
    return () => offer(undefined);
  }, [offer, label]);
}
