import { stop } from "./cycle-b";

export function start(): string {
  return stop();
}
