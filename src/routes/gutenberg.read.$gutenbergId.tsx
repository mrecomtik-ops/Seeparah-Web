import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ArrowLeft, ArrowRight, BookOpen, ChevronLeft, ChevronRight, ExternalLink } from "lucide-react";
import type { PublicGutenbergBookPayload } from "@/lib/gutenberg-r2-reader.server";

export const Route = createFileRoute("/gutenberg/read/$gutenbergId")({
  head: () => ({
    meta: [
      { title: "Read verified Gutenberg editions — Seeparah" },
      { name: "description", content: "Read an independently approved Gutenberg edition with verified source provenance in Seeparah." },
      { name: "robots", content: "noindex,follow" },
    ],
  }),
  component: GutenbergD1Reader,
});

async function fetchVerifiedEdition(id: string): Promise<PublicGutenbergBookPayload> {
  const result = await fetch("/api/gutenberg/verified/" + encodeURIComponent(id), {
    headers: { accept: "application/json" },
  });
  if (!result.ok) {
    if (result.status === 404) throw new Error("This edition is not published on Seeparah yet.");
    throw new Error("The verified manuscript is temporarily unavailable.");
  }
  return result.json() as Promise<PublicGutenbergBookPayload>;
}

function GutenbergD1Reader() {
  const { gutenbergId } = Route.useParams();
  const [page, setPage] = useState(0);
  const [fontSize, setFontSize] = useState(18);
  const [dark, setDark] = useState(false);
  const edition = useQuery({
    queryKey: ["gutenberg-verified-r2", gutenbergId],
    queryFn: () => fetchVerifiedEdition(gutenbergId),
    staleTime: 120_000,
    retry: 1,
  });
  useEffect(() => setPage(0), [gutenbergId]);
  const book = edition.data;
  const count = book?.chunks.length ?? 0;
  const selected = book?.chunks[Math.min(page, Math.max(0, count - 1))];
  return (
    <main className={"min-h-screen px-4 py-6 sm:px-6 md:py-10 " +
      (dark ? "bg-slate-950 text-slate-100" : "bg-background text-foreground")}>
      <div className="mx-auto max-w-4xl space-y-6">
        <Link to="/gutenberg"
          className="inline-flex min-h-11 items-center gap-2 rounded-xl px-3 text-sm font-semibold transition-colors hover:bg-secondary hover:text-secondary-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" /> Gutenberg catalogue
        </Link>
        {edition.isPending ? (
          <p role="status" className="rounded-xl border border-border p-8">Opening the verified book…</p>
        ) : edition.isError ? (
          <div role="alert" className="space-y-3 rounded-xl border border-border p-8">
            <p>{edition.error?.message}</p>
            {/^[1-9][0-9]{0,6}$/u.test(gutenbergId) && (
              <a className="mr-5 inline-block font-semibold underline" href={"https://www.gutenberg.org/ebooks/" + gutenbergId}>
                Open the original on Project Gutenberg
              </a>
            )}
            <button type="button" onClick={() => edition.refetch()}
              className="rounded-lg border px-4 py-2 hover:bg-secondary">Try again</button>
          </div>
        ) : book ? (
          <>
            <header className="space-y-2 text-center">
              <div className="flex items-center justify-center gap-2 text-xs font-semibold uppercase tracking-widest text-primary">
                <BookOpen className="h-4 w-4" aria-hidden="true" />
                Verified Gutenberg edition
              </div>
              <h1 className="font-display text-3xl font-semibold sm:text-4xl">{book.title}</h1>
              <p className="text-sm opacity-70">{book.author}</p>
              <p className="text-xs opacity-70">
                {book.language} · Edition {book.version} · Gutenberg #{book.id}
              </p>
            </header>
            <section aria-label="Reading settings"
              className="flex flex-wrap items-center justify-center gap-3 rounded-xl border border-current/10 px-4 py-3">
              <label className="flex items-center gap-2 text-sm">
                Text size
                <input type="range" aria-label="Text size" min={14} max={26} step={1}
                  value={fontSize} onChange={event => setFontSize(Number(event.target.value))} />
                <span className="tabular-nums">{fontSize}px</span>
              </label>
              <button type="button" onClick={() => setDark(value => !value)}
                className="min-h-10 rounded-lg border border-current/25 px-4 text-sm transition-colors hover:opacity-70">
                {dark ? "Light page" : "Dark page"}
              </button>
            </section>
            <article aria-label={"Reading page " + (page + 1)} lang={book.language}
              className={"min-h-[60vh] rounded-2xl border border-current/10 p-5 shadow-sm sm:p-10 md:p-14 " +
                (dark ? "bg-slate-900" : "bg-card")}>
              <div className="mx-auto max-w-2xl whitespace-pre-wrap break-words font-serif leading-[1.9]"
                style={{fontSize}}>
                {selected?.text ?? ""}
              </div>
            </article>
            <nav aria-label="Book pages"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-current/10 p-3">
              <button type="button" disabled={page <= 0}
                onClick={() => setPage(p => Math.max(0, p - 1))}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-current/25 px-4 text-sm font-semibold transition-opacity hover:opacity-70 disabled:opacity-35">
                <ChevronLeft className="h-4 w-4" aria-hidden="true"/> Previous
              </button>
              <span aria-live="polite" className="text-sm font-medium tabular-nums">
                Page {page + 1} of {count}
              </span>
              <button type="button" disabled={page >= count - 1}
                onClick={() => setPage(p => Math.min(count - 1, p + 1))}
                className="inline-flex min-h-11 items-center gap-2 rounded-lg border border-current/25 px-4 text-sm font-semibold transition-opacity hover:opacity-70 disabled:opacity-35">
                Next <ChevronRight className="h-4 w-4" aria-hidden="true"/>
              </button>
            </nav>
            <footer className="space-y-2 rounded-xl border border-current/10 p-4 text-sm">
              <p className="font-semibold">Source and rights provenance</p>
              <p className="opacity-80">{book.rightsEvidence}</p>
              <a href={book.originalGutenbergUrl} target="_blank" rel="noopener noreferrer"
                className="inline-flex min-h-10 items-center gap-2 text-primary underline underline-offset-4">
                Open original Gutenberg edition <ExternalLink className="h-4 w-4" aria-hidden="true" />
              </a>
              <p className="text-xs opacity-70">
                This approved source is served from a checksum-verified private R2 archive.
                Additional edition tools and offline download remain under development.
              </p>
            </footer>
            <Link to="/gutenberg" className="inline-flex items-center gap-2 text-sm font-semibold text-primary">
              Continue browsing <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </>
        ) : null}
      </div>
    </main>
  );
}
