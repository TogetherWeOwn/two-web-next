import { EventDetailShell } from "./pages-shared";
import type { RsvpRefusalModel } from "./rsvp-refusal";

export function renderRsvpRefusal(model: RsvpRefusalModel) {
  return (
    <EventDetailShell title={model.title} account={false}>
      <h1>{model.title}</h1>
      <p role="alert">{model.message}</p>
      <a href={model.returnPath}>Return to the event</a>
    </EventDetailShell>
  );
}
