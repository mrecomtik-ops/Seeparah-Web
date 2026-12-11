import {describe,expect,it} from "vitest";
import {
  GUTENBERG_PUBLISHED_PAGE_SIZE,
  parsePublishedQuery,
  publishedIndexSql,
  servePublishedGutenbergIndex,
} from "./gutenberg-published-index.server";

const makeUrl=(q="")=>new URL("https://seeparah.com/api/gutenberg/published-books.json"+q);
describe("published Gutenberg D1 index without false catalog counts",()=>{
  it("accepts bounded pagination, search and sorting",()=>{
    expect(parsePublishedQuery(makeUrl("?page=2&q=Alice%20Adventures&sort=title")))
      .toEqual({page:2,search:"Alice Adventures",language:null,sort:"title"});
    expect(GUTENBERG_PUBLISHED_PAGE_SIZE).toBe(24);
    for(const raw of ["?page=0","?page=4001","?sort=foo",
      "?q="+encodeURIComponent("A".repeat(81)),"?lang="+encodeURIComponent("';DROP TABLE")]){
      expect(()=>parsePublishedQuery(makeUrl(raw))).toThrow();
    }
  });
  it("search uses bound literal title/author substrings and never indexes unreviewed catalogue-only records",()=>{
    const x=publishedIndexSql({page:1,search:"A_%",language:"English",sort:"recent"});
    expect(x.binds).toEqual(["A_%","A_%","English"]);
    expect(x.count).toContain("e.publication_status='published'");
    expect(x.count).toContain("e.rights_status='verified'");
    expect(x.count).toContain("s.rights_status='verified'");
    expect(x.count).toContain("e.content_verified_at IS NOT NULL");
    expect(x.list).toContain("instr(lower");
    expect(x.list).toContain("LIMIT ? OFFSET ?");
    expect(x.list).not.toContain("A_%");
    expect(x.count).not.toContain("A_%");
  });
  it("responds with independent D1 published-book count and a paginated page",async()=>{
    const queries:string[]=[];
    const bound:Array<Array<string|number>>=[];
    const db={
      prepare(sql:string){
        queries.push(sql);
        return {
          bind(...args:Array<string|number>){
            bound.push(args);
            return {
              async first(){return {total:555}},
              async all(){return {success:true,results:[{id:3349,title:"A verified text",author:"Historic Author",language:"English",publishedAt:"2026-12-11 14:28:18"}]}},
            };
          },
        };
      }
    };
    const res=await servePublishedGutenbergIndex(
      new Request(makeUrl("?page=3&q=Historic&sort=recent")),{
        SEEPARAH_GUTENBERG_CATALOG:db
      });
    expect(res.status).toBe(200);
    const data=await res.json() as {total:number;page:number;items:Array<{id:number}>;hasMore:boolean};
    expect(data.total).toBe(555);
    expect(data.page).toBe(3);
    expect(data.hasMore).toBe(true);
    expect(data.items[0]?.id).toBe(3349);
    expect(queries).toHaveLength(2);
    expect(bound[0]).toEqual(["Historic","Historic"]);
    expect(bound[1]).toEqual(["Historic","Historic",24,48]);
  });
  it("does not expose missing D1 binding, errors, or invalid search requests",async()=>{
    expect((await servePublishedGutenbergIndex(new Request(makeUrl()),{})).status).toBe(503);
    expect((await servePublishedGutenbergIndex(new Request(makeUrl("?page=0")),{})).status).toBe(400);
    const result=await servePublishedGutenbergIndex(new Request(makeUrl()),{
      SEEPARAH_GUTENBERG_CATALOG:{
        prepare(){return {bind(){return{first(){throw new Error("Private D1 failure")}}}}},
      }
    });
    expect(result.status).toBe(503);
    expect((await result.text()).includes("Private D1 failure")).toBe(false);
  });
});
