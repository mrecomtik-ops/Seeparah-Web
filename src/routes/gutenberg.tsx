import { createFileRoute, Outlet } from "@tanstack/react-router";

/**
 * Gutenberg routes share this path. Child routes must be rendered through
 * an Outlet, or /gutenberg/read/:id incorrectly displays only the parent
 * catalogue even when the verified R2/D1 API serves its full text.
 *
 * /gutenberg/ => gutenberg.index.tsx
 * /gutenberg/read/:gutenbergId => gutenberg.read.$gutenbergId.tsx
 */
export const Route = createFileRoute("/gutenberg")({
  component: Outlet,
});
