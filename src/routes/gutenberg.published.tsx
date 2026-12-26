import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { z } from "zod";
import { ArrowLeft, ArrowRight, BookOpen, Search, ShieldCheck } from "lucide-react";

type PublishedBook = {
  id: number;
  title: string;
  author: string;
  language: string;
  publishedAt: string;
};
type PublishedPage = {
  page: number;
  pageSize: number;
  total: number;
  hasMore: boolean;
  items: PublishedBook[];
  snapshotAt?: string;
};
const searchSchema = z.object({
  q: z.string().max(80).optional(),
  page: z.coerce.number().int().min(1).max(4000).optional(),
  sort: z.enum(["recent", "title", "author"]).optional(),
});

export const Route = createFileRoute("/gutenberg/published")({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { title: "Published Gutenberg Books — Seeparah" },
      { name: "description", content: "Read Gutenberg books verified and hosted by Seeparah. Search actual published full-text editions rather than unhosted catalogue entries." },
    ],
  }),
  component: PublishedGutenbergPage,
});

async function fetchPublishedPage(
  q: string, page: number, sort: "recent" | "title" | "author",
): Promise<PublishedPage> {
  const query = new URLSearchParams({ page: String(page), sort });
  if (q) query.set("q",q);
  const response = await fetch("/api/gutenberg/published-books.json?" + query.toString(), {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new Error("The published Gutenberg library is unavailable.");
  const value = await response.json() as PublishedPage;
  if (!value || !Number.isSafeInteger(value.total) || value.total < 0 ||
      !Array.isArray(value.items) || !Number.isSafeInteger(value.page)) {
    throw new Error("Unexpected Gutenberg publication response");
  }
  return value;
}

function PublishedGutenbergPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const query = search.q ?? "";
  const page = search.page ?? 1;
  const sort = search.sort ?? "recent";
  const [draft, setDraft] = useState(query);
  const published = useQuery({
    queryKey: ["verified-gutenberg-published", query, page, sort],
    queryFn: () => fetchPublishedPage(query, page, sort),
    staleTime: 60_000,
    retry: 1,
    refetchOnWindowFocus: true,
  });
  const data = published.data;

  return (
    <main className="min-h-screen bg-background px-4 py-8 text-foreground sm:px-6">
      <div className="mx-auto max-w-6xl space-y-6">
        <Link to="/library" className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-primary hover:underline">
          <ArrowLeft className="h-4 w-4" aria-hidden="true" />
          Back to Seeparah library
        </Link>
        <header className="space-y-3">
          <div className="flex items-center gap-2 text-primary">
            <ShieldCheck className="h-5 w-5" aria-hidden="true" />
            <span className="text-xs font-semibold uppercase tracking-widest">Source-verified full texts</span>
          </div>
          <h1 className="font-display text-3xl font-semibold sm:text-4xl">Published Gutenberg books</h1>
          <p className="max-w-3xl text-sm leading-relaxed text-muted-foreground sm:text-base">
            These books are actually hosted in Seeparah's private archive with documented source rights and manuscript checks.
            The wider Project Gutenberg source catalogue includes titles not yet hosted here.
          </p>
          {data && (
            <p className="text-sm font-medium" aria-live="polite">
              {data.total.toLocaleString()} {data.total===1?"published book":"published books"}{query?" matching your search":""}
            </p>
          )}
          {data?.snapshotAt && (
            <p className="text-xs text-muted-foreground">Catalogue as of {new Date(data.snapshotAt).toLocaleString()}. Each book is checked again when opened.</p>
          )}
        </header>
        <div className="rounded-2xl border border-border bg-card p-4 sm:p-5">
          <form
            role="search"
            className="flex flex-col gap-3 sm:flex-row"
            onSubmit={event=>{
              event.preventDefault();
              void navigate({ search: { q: draft.trim() || undefined, page: 1, sort } });
            }}
          >
            <label htmlFor="published-gutenberg-q" className="sr-only">Search published books by title or author</label>
            <div className="relative min-w-0 flex-1">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
              <input
                id="published-gutenberg-q"
                type="search"
                value={draft}
                maxLength={80}
                onChange={event=>setDraft(event.target.value)}
                placeholder="Search published books or authors…"
                className="min-h-11 w-full rounded-xl border border-border bg-background py-2 pl-11 pr-3 text-sm outline-none focus:border-primary focus:ring-2 focus:ring-ring"
              />
            </div>
            <button type="submit" className="inline-flex min-h-11 items-center justify-center rounded-xl bg-primary px-5 text-sm font-semibold text-primary-foreground hover:opacity-90">
              Search books
            </button>
            <label className="flex items-center gap-2 text-sm text-muted-foreground">
              Sort
              <select
                value={sort}
                onChange={event=>void navigate({
                  search: { q: query || undefined, page: 1,
                    sort: event.target.value as "recent"|"title"|"author" },
                })}
                aria-label="Sort published Gutenberg books"
                className="min-h-11 rounded-xl border border-border bg-background px-3 text-foreground"
              >
                <option value="recent">Newest</option>
                <option value="title">Title A–Z</option>
                <option value="author">Author A–Z</option>
              </select>
            </label>
          </form>
        </div>

        {published.isPending ? (
          <div role="status" className="rounded-xl border border-border p-6 text-sm text-muted-foreground">Loading published books…</div>
        ) : published.isError ? (
          <div role="alert" className="rounded-xl border border-destructive/30 p-6">
            <p className="text-sm">The published list is temporarily unavailable. You can still browse the source catalogue or return to the main library.</p>
            <Link to="/gutenberg" className="mr-5 inline-block text-sm font-semibold underline">Browse source catalogue</Link>
            <button type="button" onClick={()=>void published.refetch()} className="mt-3 min-h-11 rounded-lg bg-primary px-4 text-sm font-semibold text-primary-foreground">Try again</button>
          </div>
        ) : data?.items.length===0 ? (
          <p className="rounded-xl border border-border p-6 text-sm text-muted-foreground">No verified published books match this search. Try another title or author.</p>
        ) : (
          <section aria-label="Verified published Gutenberg manuscripts" className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {(data?.items??[]).map(book=>(
              <article key={book.id} className="flex flex-col rounded-2xl border border-border bg-card p-5 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-muted-foreground">Gutenberg #{book.id}</span>
                  <span className="text-xs text-muted-foreground">{book.language}</span>
                </div>
                <h2 className="mt-3 font-display text-lg font-semibold leading-snug break-words">{book.title}</h2>
                <p className="mt-2 text-sm text-muted-foreground break-words">{book.author || "Author not listed"}</p>
                <a href={"/gutenberg/read/"+book.id}
                  className="mt-auto inline-flex min-h-11 items-center gap-2 self-start pt-4 text-sm font-semibold text-primary hover:underline">
                  <BookOpen className="h-4 w-4" aria-hidden="true"/> Read on Seeparah <ArrowRight className="h-4 w-4" aria-hidden="true"/>
                </a>
              </article>
            ))}
          </section>
        )}
        {data && data.total>data.pageSize && (
          <nav aria-label="Published Gutenberg books pagination" className="flex items-center justify-between gap-3 border-t border-border pt-5">
            <button
              type="button"
              disabled={page<=1}
              onClick={()=>void navigate({ search: {q:query||undefined,page:page-1,sort} })}
              className="min-h-11 rounded-xl border border-border px-4 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40"
            >Previous</button>
            <span className="text-center text-sm text-muted-foreground">Page {page} of {Math.max(1,Math.ceil(data.total/data.pageSize))}</span>
            <button
              type="button"
              disabled={!data.hasMore}
              onClick={()=>void navigate({ search: {q:query||undefined,page:page+1,sort} })}
              className="min-h-11 rounded-xl border border-border px-4 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40"
            >Next</button>
          </nav>
        )}
        <p className="text-xs text-muted-foreground">
          These titles have been verified and published. Unreviewed Project Gutenberg catalogue entries are not counted here.
          <Link to="/gutenberg" className="ml-1 text-primary underline underline-offset-2">Browse the complete source catalogue</Link>.
        </p>
      </div>
    </main>
  );
}
