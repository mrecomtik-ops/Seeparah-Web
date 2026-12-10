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
    for(const query of queries){
      expect(query).toContain("e.publication_status='published'");
      expect(query).toContain("e.rights_status='verified'");
      expect(query).toContain("s.rights_status='verified'");
      expect(query).toContain("e.content_verified_at IS NOT NULL");
    }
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
