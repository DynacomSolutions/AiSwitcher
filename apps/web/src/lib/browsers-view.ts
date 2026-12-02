import { boolField } from "./url-state-core";

/** Everything the Browsers page keeps in the query string. The revoke dialog is transient and stays out. */
export const BROWSERS_SCHEMA = {
  revoked: boolField(false),
};

export interface BrowsersState {
  revoked: boolean;
}
