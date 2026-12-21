import { createFileRoute, Link } from "@tanstack/react-router";
import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import {
  ArrowRight,
  BookOpen,
  Clock,
  Heart,
  Bookmark,
  Plus,
  Search,
  X,
  Library as LibraryIcon,
  ShieldCheck,
} from "lucide-react";
import {
  SAMPLE_EXCERPT_BOOK_IDS,
  DEMO_MANUSCRIPT_BOOK_IDS,
  isReligiousBook,
  type Book,
} from "@/lib/data";
import { listLibraryIndex, getLibraryPageBooks, listProgress, matchesBookSearch } from "@/lib/library";
import { useAuth } from "@/lib/use-auth";
import { BookCard } from "@/components/BookCard";
import { BookCoverFallback } from "@/components/BookCoverFallback";
import { useShelves } from "@/components/ShelfButtons";
import { coverFor, FEATURED_BOOK_ID, isLowResolutionGutenbergCover } from "@/lib/covers";
import { isSharedSacredCollectionCover } from "@/lib/sacred-cover-artwork";
import { SacredWorkIdentity } from "@/components/SacredWorkIdentity";
import { getPublicContentSettings } from "@/lib/admin/settings.functions";
import { countPagesRead } from "@/lib/reading-stats";
import { canonicalAuthorKey, formatAuthorName } from "@/lib/author-name";
import { publishedEditionVariantCounts } from "@/lib/edition-variants";
import { matchesLibraryGenre, publishedGenreFacetCounts } from "@/lib/library-genres";
import { publicBookDescription } from "@/lib/book-description";
import { COLLECTION_TOPICS } from "@/lib/collection-topics";
import { displayTitleCase } from "@/lib/display-text";
import { publishedTraditions, matchesPublishedTradition, KNOWN_SACRED_TRADITIONS } from "@/lib/library-traditions";

type NewVerifiedGutenberg = {
  id: number;
  title: string;
  author: string;
  language: string;
  publishedAt: string;
};
type VerifiedGutenbergLatest = {
  total: number;
  items: NewVerifiedGutenberg[];
};
type VerifiedGutenbergPage = VerifiedGutenbergLatest & {
  page: number;
  pageSize: number;
  hasMore: boolean;
};

async function fetchVerifiedGutenbergPage(
  query: string, page: number, sort: "default" | "title" | "author",
): Promise<VerifiedGutenbergPage> {
  const params = new URLSearchParams({ page: String(page), sort: sort === "default" ? "recent" : sort });
  if (query.trim()) params.set("q", query.trim());
  const response = await fetch("/api/gutenberg/published-books.json?" + params.toString(),
    { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error("Published Gutenberg books are temporarily unavailable");
  const value = await response.json() as VerifiedGutenbergPage;
  if (!value || !Number.isSafeInteger(value.total) || value.total < 0 ||
      !Array.isArray(value.items) || !Number.isSafeInteger(value.page) ||
      !Number.isSafeInteger(value.pageSize) || value.pageSize < 1) {
    throw new Error("Invalid published Gutenberg page");
  }
  return value;
}
async function fetchNewVerifiedGutenberg():Promise<VerifiedGutenbergLatest> {
  const response=await fetch("/api/gutenberg/published-recent.json",{headers:{Accept:"application/json"}});
  if(!response.ok)throw new Error("Verified Gutenberg collection unavailable");
  const data=await response.json() as VerifiedGutenbergLatest;
  if(!data || !Number.isSafeInteger(data.total) || data.total<0 ||
     !Array.isArray(data.items))throw new Error("Invalid Gutenberg published-editions response");
  return data;
}

const TABS = [
  { key: "all", label: "All books", icon: LibraryIcon },
  { key: "continue", label: "Continue reading", icon: ArrowRight },
  { key: "saved", label: "Saved", icon: Bookmark },
  { key: "favorite", label: "Favorites", icon: Heart },
  { key: "want_to_read", label: "Want to read", icon: Plus },
  { key: "history", label: "Reading history", icon: Clock },
] as const;

type TabKey = (typeof TABS)[number]["key"];
const TAB_KEYS = TABS.map((t) => t.key) as [TabKey, ...TabKey[]];

const searchSchema = z.object({
  tab: z.enum(TAB_KEYS).optional(),
  q: z.string().optional(),
  lang: z.string().optional(),
  genre: z.string().optional(),
  author: z.string().optional(),
  category: z.string().optional(),
  tradition: z.string().optional(),
  p: z.coerce.number().int().positive().max(10000).optional(),
  gp: z.coerce.number().int().positive().max(4000).optional(),
  sort: z.enum(["default", "title", "author"]).optional(),
});

export const Route = createFileRoute("/library")({
  validateSearch: searchSchema,
  head: () => ({
    meta: [
      { title: "Library — Seeparah" },
      {
        name: "description",
        content:
          "Browse free original-language books and reviewed translations. Search by title or author and filter by language, topic, author, or category — including the always-free Religious collection.",
      },
      { property: "og:title", content: "Library — Seeparah" },
      {
        property: "og:description",
        content:
          "Search and browse books by language and category, including the always-free Religious collection.",
      },
    ],
  }),
  component: LibraryPage,
});

function LibraryPage() {
  const { userId, displayName, isDemo, loading: authLoading } = useAuth();
  const navigate = Route.useNavigate();
  const search = Route.useSearch();
  const tab = search.tab ?? "all";
  const query = search.q ?? "";
  const requestedPage = search.p ?? 1;
  const gutenbergPage = search.gp ?? 1;
  const sort = search.sort ?? "default";
  const lang = search.lang ?? null;
  const genre = search.genre ?? null;
  const author = search.author ?? null;
  const category = search.category ?? null;
  const tradition = search.tradition ?? null;

  function updateSearch(patch: Partial<z.infer<typeof searchSchema>>) {
    navigate({ search: (prev) => ({ ...prev, ...patch, p: patch.p ?? 1, gp: patch.gp ?? 1 }), replace: true });
  }

  const booksQuery = useQuery({
    queryKey: ["library-index"],
    queryFn: listLibraryIndex,
    staleTime: 2 * 60 * 1000,
    // A window focus should not force a repeat scan of the full catalogue.
    refetchOnWindowFocus: false,
  });
  // Books physically hosted in private R2 with separately rights-verified
  // D1 publication metadata. This feed must never count 78k source-only
  // Gutenberg records as published manuscripts.
  const newGutenbergQuery = useQuery({
    queryKey: ["gutenberg-r2-d1-published-latest"],
    queryFn: fetchNewVerifiedGutenberg,
    staleTime: 90 * 1000,
    refetchOnWindowFocus: true,
  });
  const progressQuery = useQuery({
    queryKey: ["progress", userId],
    queryFn: () => listProgress(userId),
    enabled: !authLoading,
  });
  const shelvesQuery = useShelves();
  const settingsQuery = useQuery({
    queryKey: ["public-content-settings"],
    queryFn: () => getPublicContentSettings(),
  });
  const monetizationEnabled = settingsQuery.data?.["monetization_enabled"] === true;

  const books = useMemo(() => booksQuery.data ?? [], [booksQuery.data]);
  const religiousBooks = books.filter(isReligiousBook);
  const shelves = useMemo(() => shelvesQuery.data ?? [], [shelvesQuery.data]);

  // Keeps the language of the winning (highest-chunk) row alongside the
  // index — a book can have saved progress in more than one language, and
  // "Continue reading" must resend the reader to the language that
  // progress actually belongs to, not always the book's source language
  // or the device's generic language preference. See BookCard's
  // progressLanguage prop and the featured-card Link below.
  const progressByBook = useMemo(() => {
    const map = new Map<string, { lastChunkIndex: number; language: string }>();
    for (const p of progressQuery.data ?? []) {
      const prev = map.get(p.book_id);
      if (!prev || p.last_chunk_index > prev.lastChunkIndex) {
        map.set(p.book_id, { lastChunkIndex: p.last_chunk_index, language: p.language });
      }
    }
    return map;
  }, [progressQuery.data]);

  const editionVariantCounts = useMemo(() => publishedEditionVariantCounts(books), [books]);

  const authors = useMemo(() => {
    const byDisplay = new Map<string, string>();
    for (const book of books) {
      const display = canonicalAuthorKey(book.author);
      const current = byDisplay.get(display);
      if (!current || formatAuthorName(book.author).length < formatAuthorName(current).length) {
        byDisplay.set(display, book.author);
      }
    }
    return [...byDisplay.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, raw]) => raw);
  }, [books]);
  const languagesInUse = useMemo(
    () => [...new Set(books.flatMap((book) => book.available_languages))].filter((name) => name !== "Bilingual").sort(),
    [books],
  );
  const traditionsInUse = useMemo(() => publishedTraditions(books), [books]);
  const genreCounts = useMemo(() => publishedGenreFacetCounts(books), [books]);
  const genresInUse = useMemo(() => [...genreCounts.keys()].sort((a, b) => a.localeCompare(b)), [genreCounts]);
  const categoryCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const b of books) {
      for (const c of b.categories ?? []) {
        counts.set(c, (counts.get(c) ?? 0) + 1);
      }
    }
    return counts;
  }, [books]);
  const categoriesInUse = useMemo(() => {
    // Present the full editorial taxonomy, even before the first matching
    // rights-cleared edition arrives. Keep existing admin-assigned labels.
    const names = [...new Set<string>([...COLLECTION_TOPICS, ...categoryCounts.keys()])];
    return names.sort((a, b) => {
      if (a === "Religious") return -1;
      if (b === "Religious") return 1;
      return a.localeCompare(b);
    });
  }, [categoryCounts]);

  const shelfIds = useCallback(
    (kind: string) => new Set(shelves.filter((s) => s.shelf === kind).map((s) => s.book_id)),
    [shelves],
  );

  const tabBooks = useMemo(() => {
    switch (tab) {
      case "continue":
        return books.filter(
          (b) =>
            progressByBook.has(b.id) &&
            (progressByBook.get(b.id)?.lastChunkIndex ?? 0) + 1 < b.total_chunks,
        );
      case "history":
        return books.filter((b) => progressByBook.has(b.id));
      case "saved":
      case "favorite":
      case "want_to_read": {
        const ids = shelfIds(tab);
        return books.filter((b) => ids.has(b.id));
      }
      default:
        return books;
    }
  }, [tab, books, progressByBook, shelfIds]);

  const hasActiveFilters = Boolean(query.trim() || lang || genre || author || category || tradition);

  // D1 metadata has no editorial collection, genre or tradition assignments.
  // Do not silently claim those Supabase-only facets match archive titles.
  const archiveFacetsSupported = !genre && !author && !category && !tradition &&
    (!lang || lang === "English");
  const archiveSearchIsValid = query.trim().length <= 80;
  const gutenbergPageQuery = useQuery({
    queryKey: ["library-verified-gutenberg-page", query.trim(), gutenbergPage, sort],
    queryFn: () => fetchVerifiedGutenbergPage(query, gutenbergPage, sort),
    enabled: tab === "all" && archiveFacetsSupported && archiveSearchIsValid,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });

  const filtered = tabBooks.filter((b) => {
    // Search matches title or author only — the exact contract this box
    // promises ("Search by title, author…" below). Genre/category are
    // separate, explicit filter facets, not folded into free-text search.
    const matchesQuery = matchesBookSearch(b, query);
    const matchesLang = !lang || b.available_languages.includes(lang);
    const matchesGenre = matchesLibraryGenre(b, genre);
    const matchesAuthor = !author ||
      canonicalAuthorKey(b.author) === canonicalAuthorKey(author);
    const matchesCategory = !category || (b.categories ?? []).includes(category);
    const matchesTradition = matchesPublishedTradition(b, tradition);
    return matchesQuery && matchesLang && matchesGenre && matchesAuthor && matchesCategory && matchesTradition;
  });

  const sorted = sort === "default" ? filtered : [...filtered].sort((left, right) => {
    const field = sort === "author" ? "author" : "title";
    return left[field].localeCompare(right[field], undefined, { sensitivity: "base" })
      || left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
  });
  const pageCount = Math.max(1, Math.ceil(sorted.length / 24));
  const currentPage = Math.min(requestedPage, pageCount);
  const visibleBookIndex = sorted.slice((currentPage - 1) * 24, currentPage * 24);
  const visibleIds = visibleBookIndex.map((book) => book.id);
  const bookPageQuery = useQuery({
    queryKey: ["library-visible-page", visibleIds],
    queryFn: () => getLibraryPageBooks(visibleIds),
    enabled: booksQuery.isSuccess && visibleIds.length > 0,
    staleTime: 10 * 60 * 1000,
  });
  const visibleBooks = bookPageQuery.data ?? [];

  const isEmptyShelf = tabBooks.length === 0 && !hasActiveFilters;
  const isNoSearchMatch = filtered.length === 0 && !isEmptyShelf;

  const featured: Book | undefined = books.find((b) => b.id === FEATURED_BOOK_ID) ?? books[0];
  // Only the featured book needs its long description; never ship every
  // published book's entire blurb in the global search/facet index.
  const featuredDetailQuery = useQuery({
    queryKey: ["library-featured-detail", featured?.id],
    queryFn: () => getLibraryPageBooks([featured!.id]),
    enabled: Boolean(featured && tab === "all" && !hasActiveFilters),
    staleTime: 10 * 60 * 1000,
  });
  const featuredFull = featuredDetailQuery.data?.[0] ?? featured;
  const featuredIsSample = featured ? SAMPLE_EXCERPT_BOOK_IDS.has(featured.id) : false;
  const featuredIsDemo = featured ? DEMO_MANUSCRIPT_BOOK_IDS.has(featured.id) : false;
  const pagesRead = countPagesRead(progressQuery.data);
  // A failed D1 request is an unknown count, not proof that the archive
  // has zero books. Never show the legacy total as the complete library.
  const archiveAvailable = newGutenbergQuery.isSuccess;
  const archiveCount = newGutenbergQuery.data?.total ?? 0;
  const hostedCount = books.length + archiveCount;
  const counts: Record<TabKey, number | string> = {
    // The R2/D1 importer excludes Supabase Gutenberg IDs to avoid a
    // duplicate publication, but these books require their own reader.
    all: archiveAvailable ? hostedCount : booksQuery.isSuccess ? `${books.length}+` : "…",
    continue: books.filter(
      (b) =>
        progressByBook.has(b.id) &&
        (progressByBook.get(b.id)?.lastChunkIndex ?? 0) + 1 < b.total_chunks,
    ).length,
    history: books.filter((book) => progressByBook.has(book.id)).length,
    saved: shelfIds("saved").size,
    favorite: shelfIds("favorite").size,
    want_to_read: shelfIds("want_to_read").size,
  };

  return (
    <div className="min-h-screen bg-background">
      <main className="mx-auto max-w-6xl px-4 pb-24 pt-8 sm:px-6">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-sm font-medium text-muted-foreground">
              {authLoading ? (
                "Loading your library…"
              ) : isDemo ? (
                <>
                  Reading as a guest —{" "}
                  <Link
                    to="/auth"
                    search={{ redirect: "/library" }}
                    className="inline-flex min-h-11 items-center font-semibold text-primary hover:underline"
                  >
                    sign in to sync across devices
                  </Link>
                </>
              ) : (
                `Welcome back, ${displayName}`
              )}
            </p>
            <h1 className="mt-1 font-display text-3xl font-semibold tracking-tight text-foreground sm:text-4xl">
              Your library
            </h1>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-2.5 card-shadow">
            <p className="text-xs text-muted-foreground" title="Furthest source section reached in each book, not screen pages">Source sections reached</p>
            <p className="font-display text-lg font-semibold text-foreground">{pagesRead}</p>
          </div>
        </div>

        {newGutenbergQuery.data && (
          <section aria-label="Books hosted on Seeparah" className="mt-6 flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-primary/20 bg-card p-4 sm:p-5">
            <div className="space-y-1">
              <p className="text-xs font-semibold uppercase tracking-wider text-primary">Published on Seeparah</p>
              <p className="font-display text-3xl font-semibold text-foreground" aria-live="polite">{hostedCount.toLocaleString()} books</p>
              <p className="text-xs text-muted-foreground">
                {books.length.toLocaleString()} original-library books + {archiveCount.toLocaleString()} verified Gutenberg archive books.
              </p>
            </div>
            <Link to="/gutenberg/published" className="inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:opacity-90">
              Browse all {archiveCount.toLocaleString()} published Gutenberg books
              <ArrowRight className="h-4 w-4" aria-hidden="true"/>
            </Link>
          </section>
        )}

        {newGutenbergQuery.isError && booksQuery.isSuccess && (
          <p role="status" className="mt-5 rounded-xl border border-border bg-card p-4 text-sm text-muted-foreground">
            {books.length.toLocaleString()} original-library books are available. The separately hosted Gutenberg
            archive could not be counted right now; the full library contains additional published books.
          </p>
        )}

        <section aria-label="Gutenberg source catalogue" className="mt-6 flex flex-col gap-3 rounded-2xl border border-border bg-secondary/40 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5">
          <div>
            <h2 className="font-display text-lg font-semibold text-foreground">Explore the complete Gutenberg catalogue</h2>
            <p className="text-sm leading-relaxed text-muted-foreground">
              Browse 78,000+ source records, including books not yet hosted on Seeparah.
              Open their original Gutenberg editions when a verified reader is unavailable.
            </p>
          </div>
          <Link to="/gutenberg" className="inline-flex min-h-11 shrink-0 items-center justify-center gap-2 rounded-xl bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground transition-opacity hover:opacity-90">
            Search Gutenberg <ArrowRight className="h-4 w-4" aria-hidden="true" />
          </Link>
        </section>

        {tab === "all" && !hasActiveFilters && (
          <section className="mt-8 rounded-3xl border border-primary/20 bg-card p-5 card-shadow sm:p-6">
            <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
              <div className="max-w-2xl">
                <div className="flex items-center gap-2 text-primary">
                  <ShieldCheck className="h-5 w-5" />
                  <p className="text-xs font-semibold uppercase tracking-[0.18em]">Sacred Texts</p>
                </div>
                <h2 className="mt-2 font-display text-2xl font-semibold text-foreground">
                  Religious texts with their sources kept visible
                </h2>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  Sacred Texts have a dedicated reference reader for canonical navigation,
                  original-source provenance and verified existing translations. Seeparah does not
                  generate scripture translations with AI.
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-3">
                <span className="rounded-full bg-accent px-3 py-1.5 text-xs font-semibold text-accent-foreground">
                  {religiousBooks.length} published
                </span>
                <Link
                  to="/sacred-texts"
                  className="inline-flex min-h-11 items-center rounded-xl bg-primary px-4 py-2.5 text-sm font-semibold text-primary-foreground"
                >
                  Explore Sacred Texts
                </Link>
              </div>
            </div>
            {religiousBooks.length > 0 && (
              <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {religiousBooks.slice(0, 3).map((book) => (
                  <Link
                    key={book.id}
                    to="/sacred-texts/$bookId"
                    params={{ bookId: book.id }}
                    className="rounded-xl border border-border bg-background p-4 hover:bg-secondary/50"
                  >
                    <p className="font-display text-base font-semibold text-foreground">
                      {displayTitleCase(book.title)}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {book.source_language} original · source record available
                    </p>
                  </Link>
                ))}
              </div>
            )}
          </section>
        )}

        {featured && tab === "all" && !hasActiveFilters && (
          <section className="mt-8 overflow-hidden rounded-3xl border border-border bg-primary text-primary-foreground card-shadow-lg">
            <div className="grid md:grid-cols-[240px_1fr]">
              <div className="relative hidden min-h-64 md:block">
                {isSharedSacredCollectionCover(featuredFull!) ? (
                  <SacredWorkIdentity book={featuredFull!} language={lang} />
                ) : coverFor(featured.id, featuredFull?.cover_url) ? (
                  <img
                    src={coverFor(featured.id, featuredFull?.cover_url)!}
                    alt={`Cover of ${displayTitleCase(featured.title)}`}
                    loading="lazy"
                    className={`absolute inset-0 m-auto h-full w-full ${isLowResolutionGutenbergCover(featuredFull?.cover_url) ? "max-h-[300px] max-w-[200px] bg-card object-contain" : featured.genre === "Sacred Text" || /gutenberg/i.test(featured.source_edition_id ?? "") ? "bg-card object-contain" : "object-cover"}`}
                  />
                ) : (
                  <BookCoverFallback bookId={featured.id}
                    title={displayTitleCase(featured.title)}
                    author={formatAuthorName(featured.author)}
                    language={featured.source_language} />
                )}
              </div>
              <div className="p-6 sm:p-8">
                <p className="text-xs font-semibold uppercase tracking-[0.2em] text-accent">
                  Featured
                  {featuredIsSample ? " · Sample chapters" : featuredIsDemo ? " · Demo" : ""}
                </p>
                <h2 className="mt-2 font-display text-2xl font-semibold sm:text-3xl">
                  {displayTitleCase(featured.title)}
                </h2>
                <p className="mt-1 text-sm opacity-80">{formatAuthorName(featured.author)}</p>
                <p className="mt-4 max-w-xl leading-relaxed opacity-90">
                  {publicBookDescription({
                    title: featured.title,
                    author: formatAuthorName(featured.author),
                    sourceLanguage: featured.source_language,
                    description: featuredFull?.description ?? null,
                  })}
                </p>
                {featuredIsSample && (
                  <p className="mt-2 max-w-xl text-xs opacity-75">
                    This edition includes the opening {featured.total_chunks}{" "}
                    {featured.total_chunks === 1 ? "page" : "pages"} only — not the complete work.
                  </p>
                )}
                <Link
                  to="/read/$bookId"
                  params={{ bookId: featured.id }}
                  search={{
                    lang: progressByBook.get(featured.id)?.language ?? featured.source_language,
                  }}
                  className="mt-6 inline-flex items-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-semibold text-accent-foreground transition-transform hover:-translate-y-0.5"
                >
                  {progressByBook.has(featured.id) ? "Continue reading" : "Start reading"}
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            </div>
          </section>
        )}

        <div className="mt-8 -mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <div className="flex w-max gap-2 sm:w-auto sm:flex-wrap" role="group" aria-label="Library reading shelves">
            {TABS.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                onClick={() => updateSearch({ tab: key === "all" ? undefined : key })}
                aria-pressed={tab === key}
                className={`inline-flex min-h-11 items-center gap-1.5 whitespace-nowrap rounded-full px-4 py-2 text-sm font-semibold transition-[color,background-color,box-shadow,transform] duration-150 focus-visible:ring-2 focus-visible:ring-ring active:scale-[0.98] ${
                  tab === key
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-secondary-foreground hover:bg-accent"
                }`}
              >
                <Icon className="h-3.5 w-3.5" /> {label}
                <span className="opacity-70">{counts[key]}</span>
              </button>
            ))}
          </div>
        </div>

        {books.length === 0 && progressByBook.size > 0 && (
          <p className="mt-3 text-xs text-muted-foreground">
            {progressByBook.size} previous reading{" "}
            {progressByBook.size === 1 ? "record is" : "records are"} preserved in your account,
            even though those editions are not currently public.
          </p>
        )}

        <div className="mt-6 flex flex-col gap-3">
          <div className="relative">
            <Search className="absolute left-4 top-1/2 h-5 w-5 -translate-y-1/2 text-muted-foreground" />
            <input
              value={query}
              onChange={(e) => updateSearch({ q: e.target.value || undefined })}
              placeholder="Search by title or author…"
              aria-label="Search the library by title or author"
              className="w-full rounded-2xl border-2 border-primary/25 bg-card py-4 pl-12 pr-12 text-base text-foreground card-shadow-lg outline-none placeholder:text-muted-foreground focus:border-primary focus:ring-2 focus:ring-ring"
            />
            {query && (
              <button
                onClick={() => updateSearch({ q: undefined })}
                aria-label="Clear search"
                className="absolute right-3 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-secondary hover:text-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            )}
          </div>
          {books.length > 0 && (
            <>
              <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-5">
                <Select
                  label="Language"
                  value={lang}
                  options={languagesInUse}
                  onChange={(v) => updateSearch({ lang: v ?? undefined })}
                />
                <Select
                  label="Author"
                  value={author}
                  options={authors}
                  formatOption={formatAuthorName}
                  onChange={(v) => updateSearch({ author: v ?? undefined })}
                />
                <Select
                  label="Tradition"
                  allLabel="All traditions"
                  value={tradition}
                  options={traditionsInUse}
                  onChange={(v) => updateSearch({ tradition: v ?? undefined })}
                />
                <Select
                  label="Genre / subject"
                  allLabel="All genres and subjects"
                  value={genre}
                  options={genresInUse}
                  formatOption={(name) => `${name} (${genreCounts.get(name) ?? 0})`}
                  onChange={(v) => updateSearch({ genre: v ?? undefined })}
                />
                <Select
                  label="Collection / topic"
                  allLabel="All collections and topics"
                  value={category}
                  options={categoriesInUse.filter((name) => !KNOWN_SACRED_TRADITIONS.includes(name as typeof KNOWN_SACRED_TRADITIONS[number]))}
                  formatOption={(name) => `${name} (${categoryCounts.get(name) ?? 0})`}
                  disableOption={(name) => (categoryCounts.get(name) ?? 0) === 0}
                  onChange={(v) => updateSearch({ category: v ?? undefined })}
                />
              </div>
              {hasActiveFilters && (
                <button
                  onClick={() =>
                    updateSearch({
                      q: undefined,
                      lang: undefined,
                      genre: undefined,
                      author: undefined,
                      category: undefined,
                      tradition: undefined,
                    })
                  }
                  className="min-h-10 self-start rounded-lg px-2 text-xs font-semibold text-primary hover:bg-secondary hover:underline"
                >
                  Reset all filters
                </button>
              )}
            </>
          )}
        </div>

        {tab === "all" && (
          <section className="mt-8 rounded-2xl border border-primary/20 bg-card p-4 sm:p-6"
            aria-label="Verified Gutenberg archive results">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="font-display text-xl font-semibold text-foreground">Published Gutenberg books</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                  {archiveFacetsSupported && gutenbergPageQuery.data
                    ? gutenbergPageQuery.data.total.toLocaleString() + " verified archive books" + (query.trim() ? " matching this search" : "")
                    : archiveFacetsSupported ? "Search and browse full-text Gutenberg editions here." :
                    "Collection, genre, tradition and author facets currently describe only the original library."}
                </p>
              </div>
              <Link to="/gutenberg/published" className="inline-flex min-h-10 items-center text-sm font-semibold text-primary hover:underline">
                Dedicated Gutenberg browser <ArrowRight className="ml-1 h-4 w-4" aria-hidden="true" />
              </Link>
            </div>
            {!archiveFacetsSupported ? (
              <p className="rounded-lg bg-secondary/40 p-4 text-sm text-muted-foreground">
                Clear the editorial facets or switch to English to include these additional published editions.
                They are not hidden or unpublished.
              </p>
            ) : !archiveSearchIsValid ? (
              <p className="rounded-lg bg-secondary/40 p-4 text-sm text-muted-foreground">
                Shorten the search to 80 characters to search the Gutenberg archive.
              </p>
            ) : gutenbergPageQuery.isPending ? (
              <p role="status" className="p-4 text-sm text-muted-foreground">Loading verified Gutenberg books…</p>
            ) : gutenbergPageQuery.isError ? (
              <div role="alert" className="rounded-lg border border-destructive/30 p-4 text-sm">
                <p>The verified Gutenberg archive is temporarily unavailable. The original library is unaffected.</p>
                <button type="button" onClick={() => void gutenbergPageQuery.refetch()}
                  className="mt-3 min-h-10 rounded-lg border border-border px-4 font-semibold">Retry archive</button>
              </div>
            ) : gutenbergPageQuery.data?.items.length === 0 ? (
              <p className="rounded-lg bg-secondary/40 p-4 text-sm text-muted-foreground">
                No published Gutenberg books match this search. Try a different title or author.
              </p>
            ) : (
              <>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                  {(gutenbergPageQuery.data?.items ?? []).map(item => (
                    <article key={item.id} className="flex flex-col gap-2 rounded-xl border border-border bg-secondary/30 p-4">
                      <p className="text-xs text-muted-foreground">Project Gutenberg #{item.id} · {item.language}</p>
                      <h3 className="font-display text-base font-semibold leading-snug break-words">{item.title}</h3>
                      <p className="text-xs text-muted-foreground break-words">{item.author || "Author not listed"}</p>
                      <a href={"/gutenberg/read/" + encodeURIComponent(item.id)}
                        className="mt-auto inline-flex min-h-10 items-center gap-2 self-start text-sm font-semibold text-primary hover:underline">
                        <BookOpen className="h-4 w-4" aria-hidden="true" /> Read on Seeparah
                      </a>
                    </article>
                  ))}
                </div>
                {gutenbergPageQuery.data && gutenbergPageQuery.data.total > gutenbergPageQuery.data.pageSize && (
                  <nav className="mt-5 flex items-center justify-center gap-3" aria-label="Gutenberg archive result pages">
                    <button type="button" disabled={gutenbergPage <= 1}
                      onClick={() => updateSearch({ gp: gutenbergPage - 1 })}
                      className="min-h-10 rounded-lg border border-border px-4 text-sm font-semibold disabled:opacity-40">Previous</button>
                    <span className="text-sm text-muted-foreground">
                      Page {gutenbergPage} of {Math.ceil(gutenbergPageQuery.data.total / gutenbergPageQuery.data.pageSize)}
                    </span>
                    <button type="button" disabled={!gutenbergPageQuery.data.hasMore}
                      onClick={() => updateSearch({ gp: gutenbergPage + 1 })}
                      className="min-h-10 rounded-lg border border-border px-4 text-sm font-semibold disabled:opacity-40">Next</button>
                  </nav>
                )}
              </>
            )}
          </section>
        )}

        {books.length > 0 && tab === "all" && traditionsInUse.length > 0 && !hasActiveFilters && (
          <section className="mt-5 rounded-xl border border-border bg-card p-4" aria-label="Explore sacred traditions">
            <h2 className="font-display text-base font-semibold text-foreground">Explore traditions</h2>
            <p className="mt-1 text-xs text-muted-foreground">
              Each tradition is based on the published source catalog, not inferred from a book's subject.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {traditionsInUse.map((name) => (
                <button type="button" key={name}
                  onClick={() => updateSearch({ tradition: name })}
                  className="min-h-11 rounded-full border border-primary/25 bg-background px-4 py-2 text-xs font-semibold text-primary hover:bg-secondary">
                  {name} <span className="text-muted-foreground">
                    ({religiousBooks.filter((book) => (book.categories ?? []).includes(name)).length})
                  </span>
                </button>
              ))}
            </div>
          </section>
        )}
        {books.length > 0 && categoriesInUse.length > 0 && tab === "all" && !hasActiveFilters && (
          <details className="mt-5 rounded-xl border border-border bg-card p-3">
            <summary className="flex min-h-11 cursor-pointer items-center text-sm font-semibold text-foreground">
              Explore all {categoriesInUse.length} catalog categories
            </summary>
            <p className="mt-2 text-xs text-muted-foreground">
              Collection and topic labels are separate from verified traditions.
              Use the filters above to narrow results, or choose a topic below.
            </p>
            <div className="mt-3 flex flex-wrap gap-2">
              {categoriesInUse.filter((name) => !KNOWN_SACRED_TRADITIONS.includes(name as typeof KNOWN_SACRED_TRADITIONS[number])).map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => updateSearch({ category: c })}
                  disabled={(categoryCounts.get(c) ?? 0) === 0}
                  title={(categoryCounts.get(c) ?? 0) === 0 ? "No published books in this collection yet" : undefined}
                  className="min-h-11 rounded-full border border-border bg-background px-4 py-2 text-xs font-semibold text-foreground hover:bg-secondary disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {c} <span className="text-muted-foreground">({categoryCounts.get(c) ?? 0})</span>
                </button>
              ))}
            </div>
          </details>
        )}

        <section className="mt-8">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display text-xl font-semibold text-foreground">
              {TABS.find((t) => t.key === tab)?.label}
            </h2>
            <div className="flex flex-wrap items-center gap-3">
              {!booksQuery.isLoading && (
                <p className="text-sm text-muted-foreground">
                  {filtered.length} {filtered.length === 1 ? "original-library book" : "original-library books"}
                  {tab === "all" && archiveFacetsSupported && gutenbergPageQuery.data
                    ? " + " + gutenbergPageQuery.data.total.toLocaleString() + " verified Gutenberg books"
                    : tab === "all" && !hasActiveFilters && archiveCount > 0
                      ? " + " + archiveCount.toLocaleString() + " verified Gutenberg books"
                      : tab === "all" && !archiveAvailable ? " + Gutenberg archive temporarily unavailable" : ""}
                </p>
              )}
              <label className="inline-flex min-h-11 items-center gap-2 text-xs font-semibold text-foreground">
                Sort by
                <select
                  aria-label="Sort library books"
                  value={sort}
                  onChange={(event) => updateSearch({ sort: event.target.value as "default" | "title" | "author" })}
                  className="min-h-11 rounded-lg border border-border bg-card px-3 text-sm font-medium text-foreground"
                >
                  <option value="default">Recommended order</option>
                  <option value="title">Title A–Z</option>
                  <option value="author">Author A–Z</option>
                </select>
              </label>
            </div>
          </div>
          {booksQuery.isLoading ? (
            <div role="status" aria-label="Loading published book results">
              <div className="mt-6 grid grid-cols-2 gap-5 sm:grid-cols-3 lg:grid-cols-4" aria-hidden="true">
                {Array.from({ length: 24 }, (_, i) => (
                  <div key={i} className="overflow-hidden rounded-2xl border border-border bg-card">
                    <div className="aspect-[2/3] animate-pulse bg-secondary" />
                    <div className="space-y-2 p-3">
                      <div className="h-4 w-4/5 animate-pulse rounded bg-secondary" />
                      <div className="h-3 w-2/3 animate-pulse rounded bg-secondary" />
                    </div>
                  </div>
                ))}
              </div>
              <span className="sr-only">Loading published books…</span>
            </div>
          ) : booksQuery.isError ? (
            <div className="mt-6 rounded-2xl border border-destructive/30 bg-card p-8 text-center card-shadow sm:p-12">
              <BookOpen className="mx-auto h-10 w-10 text-destructive/60" />
              <p className="mt-3 font-display text-lg font-semibold text-foreground">
                The library couldn't load
              </p>
              <p className="mx-auto mt-1 max-w-md text-sm text-muted-foreground">
                This is a catalog connection error, not an empty library. Try the request again.
              </p>
              <button
                type="button"
                onClick={() => void booksQuery.refetch()}
                className="mt-5 min-h-11 rounded-xl bg-primary px-5 py-2.5 text-sm font-semibold text-primary-foreground hover:brightness-95 active:scale-[0.98]"
              >
                Try again
              </button>
            </div>
          ) : books.length === 0 && tab === "all" && !hasActiveFilters && archiveCount === 0 ? (
            <div className="mt-6 rounded-2xl border border-dashed border-border bg-card p-8 text-center card-shadow sm:p-12">
              <BookOpen className="mx-auto h-10 w-10 text-muted-foreground/50" />
              <p className="mt-3 font-display text-lg font-semibold text-foreground">
                No books are published yet
              </p>
              <p className="mx-auto mt-1 max-w-lg text-sm text-muted-foreground">
                {pagesRead > 0
                  ? "Your previous reading progress, highlights and history are still saved. The public catalog is intentionally empty while cleared, reviewed editions are prepared."
                  : "The public catalog is intentionally empty until a cleared, reviewed edition is published. Search and browsing will populate automatically as books go live."}
              </p>
            </div>
          ) : filtered.length === 0 && isEmptyShelf ? (
            <div className="mt-6 rounded-2xl border border-dashed border-border bg-card p-12 text-center card-shadow">
              <BookOpen className="mx-auto h-10 w-10 text-muted-foreground/50" />
              <p className="mt-3 font-display text-lg font-semibold text-foreground">
                Nothing on this shelf yet
              </p>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
                Tap the heart, bookmark or plus on any book cover to build your own shelves — or
                start reading to fill your history.
              </p>
              <button
                onClick={() => updateSearch({ tab: undefined })}
                className="mt-5 rounded-xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground"
              >
                Browse all books
              </button>
            </div>
          ) : filtered.length === 0 && isNoSearchMatch &&
             !(tab === "all" && (gutenbergPageQuery.data?.total ?? 0) > 0) ? (
            <div className="mt-6 rounded-2xl border border-dashed border-border bg-card p-12 text-center card-shadow">
              <Search className="mx-auto h-10 w-10 text-muted-foreground/50" />
              <p className="mt-3 font-display text-lg font-semibold text-foreground">
                {query.trim() ? `No results for "${query.trim()}"` : "No books match these filters"}
              </p>
              <p className="mx-auto mt-1 max-w-sm text-sm text-muted-foreground">
                Try a different search term, or clear your filters to see everything on this shelf.
              </p>
              <button
                onClick={() =>
                  updateSearch({
                    q: undefined,
                    lang: undefined,
                    genre: undefined,
                    author: undefined,
                    category: undefined,
                  })
                }
                className="mt-5 rounded-xl bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground"
              >
                Clear search & filters
              </button>
            </div>
          ) : (
            <>
              {bookPageQuery.isError ? (
                <div role="alert" className="mt-6 rounded-xl border border-destructive/30 bg-card p-6 text-sm">
                  <p>These published books could not be loaded. Your filters and lists are unchanged.</p>
                  <button type="button" onClick={() => void bookPageQuery.refetch()}
                    className="mt-3 min-h-11 rounded-lg border border-border px-4 font-semibold">
                    Retry loading books
                  </button>
                </div>
              ) : bookPageQuery.isPending ? (
                <div role="status" aria-busy="true" aria-label="Loading the selected page of books"
                  className="mt-6 grid grid-cols-2 gap-5 sm:grid-cols-3 lg:grid-cols-4">
                  {visibleBookIndex.map((b) => (
                    <div key={b.id} className="aspect-[2/3] animate-pulse rounded-2xl bg-secondary" />
                  ))}
                </div>
              ) : (
                <div className="mt-6 grid grid-cols-2 gap-5 sm:grid-cols-3 lg:grid-cols-4">
                  {visibleBooks.map((b) => (
                    <BookCard key={b.id} book={b}
                      progress={progressByBook.get(b.id)?.lastChunkIndex ?? null}
                      preferredLanguage={lang}
                      progressLanguage={progressByBook.get(b.id)?.language ?? null}
                      monetizationEnabled={monetizationEnabled}
                      alternateEditionCount={editionVariantCounts.get(b.id) ?? 1}
                    />
                  ))}
                </div>
              )}
              {pageCount > 1 && (
                <nav className="mt-6 flex flex-wrap items-center justify-center gap-3" aria-label="Library result pages">
                  <button type="button" disabled={currentPage <= 1} onClick={() => updateSearch({ p: currentPage - 1 })} className="min-h-11 rounded-xl border border-border bg-card px-4 text-sm font-semibold text-foreground disabled:opacity-40">Previous</button>
                  <span className="text-sm text-muted-foreground" aria-live="polite">Page {currentPage} of {pageCount} · {filtered.length} books</span>
                  <button type="button" disabled={currentPage >= pageCount} onClick={() => updateSearch({ p: currentPage + 1 })} className="min-h-11 rounded-xl border border-border bg-card px-4 text-sm font-semibold text-foreground disabled:opacity-40">Next</button>
                </nav>
              )}
            </>
          )}
        </section>
      </main>
    </div>
  );
}

function Select({
  label,
  allLabel,
  value,
  options,
  onChange,
  formatOption,
  disableOption,
}: {
  label: string;
  /** Text for the blank/"any value" option, e.g. "All categories". Naive
   * `${label.toLowerCase()}s` pluralization breaks on words like
   * "Category" -> "categorys" — pass this explicitly for any label whose
   * plural isn't just "+s". */
  allLabel?: string;
  value: string | null;
  options: string[];
  onChange: (v: string | null) => void;
  formatOption?: (value: string) => string;
  disableOption?: (value: string) => boolean;
}) {
  return (
    <label className="min-w-0 flex flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <select
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || null)}
        className="min-w-0 w-full max-w-full rounded-xl border border-border bg-card px-3 py-2.5 text-sm text-foreground card-shadow outline-none focus:ring-2 focus:ring-ring"
      >
        <option value="">{allLabel ?? `All ${label.toLowerCase()}s`}</option>
        {options.map((o) => (
          <option key={o} value={o} disabled={disableOption?.(o)}>
            {formatOption ? formatOption(o) : o}
          </option>
        ))}
      </select>
    </label>
  );
}