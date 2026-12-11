import DocumentTiming from "./lighthouse-document-timing.mjs";

export default {
  extends: "lighthouse:default",
  settings: { onlyAudits: ["main-document-timing"] },
  audits: [DocumentTiming],
};
