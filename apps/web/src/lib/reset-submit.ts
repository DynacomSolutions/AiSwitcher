/**
 * The one-press guard of a reset dialog. `begin()` hands out the request ID and blocks a second press while one is in flight.
 * `fail()` frees the button after an error and KEEPS the ID: a retry sends the same ID, so the provider cannot spend a second credit.
 */
export function createResetSubmit(newId: () => string = () => crypto.randomUUID()) {
  let id: string | null = null;
  let busy = false;
  return {
    get blocked(): boolean { return busy; },
    begin(): string | null {
      if (busy) return null;
      busy = true;
      id ??= newId();
      return id;
    },
    fail(): void { busy = false; },
  };
}
