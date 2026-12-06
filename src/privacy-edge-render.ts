// The installed facade and SvelteKit hook are bundled separately. Authorize
// just the Request passed by the service entrypoint, within this isolate.
const privacyRenderKey = Symbol.for("two-web-next.privacy-edge-render");
const scope = globalThis as typeof globalThis & { [privacyRenderKey]?: WeakSet<Request> };
const privacyRenders = (scope[privacyRenderKey] ??= new WeakSet<Request>());

export function isPrivacyEdgeRender(request: Request): boolean {
  return privacyRenders.has(request);
}

export async function renderPrivacyAtEdge(
  request: Request,
  render: () => Promise<Response>,
): Promise<Response> {
  privacyRenders.add(request);
  try {
    return await render();
  } finally {
    privacyRenders.delete(request);
  }
}
