function decodePath(value: string, decode: (value: string) => string): string {
  try {
    return decode(value);
  } catch {
    return value.replace(/(?:%[0-9a-f]{2})+/gi, (part) => {
      try {
        return decode(part);
      } catch {
        return part;
      }
    });
  }
}

/** Decode the routing path while keeping encoded separators and percent signs. */
export const decodeRoutePath = (path: string): string =>
  decodePath(path.replaceAll("%25", "%2525"), decodeURI);

/** Decode one captured route parameter, including reserved characters. */
export const decodeRouteParameter = (parameter: string): string =>
  decodePath(parameter, decodeURIComponent);
