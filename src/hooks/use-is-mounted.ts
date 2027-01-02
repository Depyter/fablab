import { useSyncExternalStore } from "react";

const emptySubscribe = () => () => {};

/** True after hydration on the client, false during SSR and the first render. */
export function useIsMounted(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}
