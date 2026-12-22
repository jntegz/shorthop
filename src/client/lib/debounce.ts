import { useEffect, useState } from "react";

/** A search as typed, once typing pauses: each new value asks the server. Cleared at once. */
export function useDebounced(text: string, ms = 300): string {
  const [settled, setSettled] = useState(text);
  useEffect(() => {
    const t = setTimeout(() => setSettled(text), ms);
    return () => clearTimeout(t);
  }, [text, ms]);
  return text === "" ? "" : settled;
}
