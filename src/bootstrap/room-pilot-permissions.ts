import { haltRegistry } from "@usecases/signal/halt-registry";

/** Room host combines its live binding/role resolution with the existing process halt rule. */
export function pilotActorAllowed(otterId: string, current: () => boolean): boolean {
  return !haltRegistry.isHalted(otterId) && current();
}
