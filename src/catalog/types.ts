export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** One documented parameter or body field. `type` is the docs' own word: string, number, integer, boolean, array, object or any. */
export interface FieldSpec {
  name: string;
  type: string;
  required: boolean;
  enum?: Array<string | number>;
  description?: string;
  deprecated?: boolean;
}

/** One documented Shopmonkey REST route, as published at shopmonkey.dev/resources. Paths omit the /v3 prefix. */
export interface RouteSpec {
  id: string;
  method: HttpMethod;
  path: string;
  resource: string;
  title: string;
  description?: string;
  pathParams: FieldSpec[];
  query: FieldSpec[];
  /**
   * Request body, when the route takes one. An empty `fields` list means the
   * docs show a JSON body without publishing its fields (a union or array schema).
   * `nested` holds the documented properties of object-typed fields, keyed by field name.
   */
  body?: { fields: FieldSpec[]; nested?: Record<string, FieldSpec[]> };
  /**
   * 'webapp': a route the Shopmonkey web app calls that shopmonkey.dev does not publish, curated and live-tested
   * (catalog/webapp-routes.ts). 'webapp-census': one of the app-only routes found by reading the web app's code
   * (catalog/webapp-census.generated.ts): its query and body are not published, so they are passed through as given.
   */
  source?: 'webapp' | 'webapp-census';
  /** Overrides the method-based read/write split (a census POST the app uses only to read). */
  access?: 'read' | 'write';
  /** Census only: the screen area that calls it, and how sure the census is of the method. */
  area?: string;
  certainty?: 'high' | 'medium' | 'low';
  /** Census only: top-level body fields seen in the app's code (a hint, not a contract). */
  bodySeen?: string[];
  /** Census only: why a human yes is needed beyond the usual confirm (money, deletes, messages...). */
  gate?: string;
  /** Census only: what a live probe through this server found. */
  live?: { verdict: string; at: string; note?: string };
}
