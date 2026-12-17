import type { OrFactory, SyncAdapter } from "./types";

/**
 * Wraps a value-or-factory into a lazy proxy that only instantiates
 * when a property is first accessed. If the value is already an instance,
 * returns it as-is (zero overhead).
 *
 * Methods are bound to the underlying instance so internal `this` mutations
 * (e.g. `this.writerClient = ...` in `BigQueryAdapter` or
 * `this._client = ...` in `MeilisearchAdapter`) and ES private fields
 * operate on the real target rather than the Proxy shell.
 */
export function lazyProxy<T extends object>(v: OrFactory<T>): T {
  if (typeof v !== "function") return v;
  const factory = v as () => T;
  let instance: T | undefined;
  const resolve = (): T => (instance ??= factory());
  return new Proxy({} as T, {
    get(_target, prop) {
      if (
        !instance &&
        prop === "name" &&
        typeof (factory as any).adapterName === "string"
      ) {
        return (factory as any).adapterName;
      }
      const target = resolve();
      const val = (target as any)[prop];
      return typeof val === "function" ? val.bind(target) : val;
    },
    set(_target, prop, val) {
      const target = resolve();
      (target as any)[prop] = val;
      return true;
    },
    has(_target, prop) {
      return prop in (resolve() as object);
    },
    deleteProperty(_target, prop) {
      return Reflect.deleteProperty(resolve() as object, prop);
    },
    ownKeys() {
      return Reflect.ownKeys(resolve() as object);
    },
    getOwnPropertyDescriptor(_target, prop) {
      const desc = Object.getOwnPropertyDescriptor(
        resolve() as object,
        prop,
      );
      return desc ? { ...desc, configurable: true } : undefined;
    },
    getPrototypeOf() {
      return Object.getPrototypeOf(resolve() as object);
    },
  });
}

/**
 * Memoizes a zero-arg factory so multiple consumers (e.g. sync worker + sync admin)
 * share the exact same lazily created value without instantiating it at module-load time.
 */
export function memoizeFactory<T>(v: OrFactory<T>): OrFactory<T> {
  if (typeof v !== "function") return v;
  const factory = v as () => T;
  let resolved = false;
  let value!: T;
  return () => {
    if (!resolved) {
      value = factory();
      resolved = true;
    }
    return value;
  };
}

/**
 * Normalizes `adapter` / `adapters` config options into a lazy `() => SyncAdapter[]`
 * resolver without invoking any factory at module-load time.
 */
export function createLazyAdaptersResolver(
  rawAdapter?: OrFactory<SyncAdapter | SyncAdapter[]>,
  rawAdaptersList?: OrFactory<SyncAdapter>[],
): () => SyncAdapter[] {
  if (rawAdaptersList) {
    const proxied = rawAdaptersList.map((a) => lazyProxy(a));
    return () => proxied;
  }
  if (Array.isArray(rawAdapter)) {
    const proxied = rawAdapter.map((a) =>
      lazyProxy(a as OrFactory<SyncAdapter>),
    );
    return () => proxied;
  }
  if (typeof rawAdapter === "function") {
    let resolved: SyncAdapter[] | undefined;
    return () => {
      if (!resolved) {
        const out = (rawAdapter as () => SyncAdapter | SyncAdapter[])();
        resolved = Array.isArray(out)
          ? out.map((a) => lazyProxy(a as OrFactory<SyncAdapter>))
          : [out];
      }
      return resolved;
    };
  }
  const single = rawAdapter ? [rawAdapter] : [];
  return () => single;
}
