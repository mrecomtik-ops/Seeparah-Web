import {describe,expect,it} from "vitest";
import {serveD1PublishedRecent} from "./gutenberg-r2-reader.server";

describe("Seeparah main library Gutenberg R2/D1 publications feed",()=>{
  it("fails closed when the private D1 binding is missing",async()=>{
    const response=await serveD1PublishedRecent({});
    expect(response.status).toBe(503);
  });
  it("shows genuinely published rights-verified editions only",async()=>{
    const queries:string[]=[];
    const fakeDb={
      prepare(sql:string){
        queries.push(sql);
        return {
          async first(){return {total:3}},
          async all(){return {success:true,results:[
            {id:5,title:"The United States Constitution",author:"United States",language:"English",publishedAt:"2026-12-07 12:47:02"},
          ]}},
        };
      },
    };
    const response=await serveD1PublishedRecent({SEEPARAH_GUTENBERG_CATALOG:fakeDb});
    const value=await response.json() as {total:number;items:Array<{id:number}>};
    expect(response.status).toBe(200);
    expect(value.total).toBe(3);
    expect(value.items).toHaveLength(1);
    expect(value.items[0]?.id).toBe(5);
    expect(queries).toHaveLength(2);
    // Count comes from the publisher's atomic checkpoint, avoiding a joined
    // full-table count on every anonymous library visit.
    expect(queries[0]).toContain("gutenberg_catalog_pipeline_state");
    expect(queries[0]).not.toContain("gutenberg_published_editions");
    const listing=queries[1]!;
    expect(listing).toContain("e.publication_status='published'");
    expect(listing).toContain("e.rights_status='verified'");
    expect(listing).toContain("s.rights_status='verified'");
    expect(listing).toContain("e.content_verified_at IS NOT NULL");
  });
  it("returns a safe temporary error if an edition-count query fails",async()=>{
    const response=await serveD1PublishedRecent({
      SEEPARAH_GUTENBERG_CATALOG:{
        prepare(){return{async first(){throw new Error("Synthetic D1 outage")}}}
      }
    });
    expect(response.status).toBe(503);
    expect((await response.text()).includes("Synthetic D1 outage")).toBe(false);
  });
});
