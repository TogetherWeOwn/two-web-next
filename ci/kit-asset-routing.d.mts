export declare const KIT_RUN_WORKER_FIRST: false;
export declare const SHORT_TTL_ASSET: RegExp;
export declare function publicAssetPaths(root?: string): string[];
export declare function assertEdgeServablePublicFiles(
  paths: readonly string[],
  inventory: ReadonlyArray<{ path: string }>,
  kitRouteDirs?: readonly string[],
): void;
export declare function assertCheckoutEdgeAssets(root?: string): void;
