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
  /** 'webapp': a route the Shopmonkey web app calls that shopmonkey.dev does not publish (catalog/webapp-routes.ts). */
  source?: 'webapp';
}
