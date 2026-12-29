import { useRef, useState } from 'react';

export const useClipboardCopy = () => {
  const attemptRef = useRef(0);
  const [failed, setFailed] = useState(false);

  const reset = () => {
    attemptRef.current += 1;
    setFailed(false);
  };
  const copy = async (value: string) => {
    reset();
    const attempt = attemptRef.current;
    try {
      await navigator.clipboard?.writeText(value);
    } catch {
      if (attemptRef.current === attempt) setFailed(true);
    }
  };

  return { copy, failed, reset };
};
