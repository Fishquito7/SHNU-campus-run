/// <reference types="vite/client" />

declare global {
  interface Window {
    go?: {
      main?: {
        Backend?: Record<string, (...args: unknown[]) => Promise<unknown>>;
      };
    };
    runtime?: {
      EventsOn?: (eventName: string, cb: (...data: unknown[]) => void) => () => void;
    };
  }
}

export {};
