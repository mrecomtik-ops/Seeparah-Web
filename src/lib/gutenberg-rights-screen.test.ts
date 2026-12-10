import {describe,expect,it} from "vitest";
import {
  screenClassicGutenbergEvidence,
  normalizeSourceIdentity,
  SCREEN_MAX_ATTEMPTS,
  verifyClassicFromOfficialRdf,
  type ScreeningSource, type ExternalGutenbergMetadata,
} from "./admin/gutenberg-rights-screen.server";

const source: ScreeningSource={
  gutenberg_id:4,
  title:"Lincoln's Gettysburg Address\r\nGiven November 19, 1863 on the battlefield near Gettysburg, Pennsylvania, USA",
  authors:"Lincoln, Abraham, 1809-1865",
  languages:'["en"]',
  source_type:"Text",
  source_catalog_url:"https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv",
  rights_status:"unreviewed",
  original_publication_year:null,
};
const metadata:ExternalGutenbergMetadata={
  id:4,title:source.title,media_type:"Text",copyright:false,
  languages:["en"],authors:[{name:"Lincoln, Abraham",death_year:1865}],
  editors:[],translators:[],subjects:["Gettysburg, Battle of, 1863"],
  formats:{"text/plain; charset=utf-8":"https://gutenberg.pglaf.org/cache/epub/4/pg4.txt"},
};
const rdf=(id:number,rights:string)=>
  `<rdf:RDF><pgterms:ebook rdf:about="ebooks/${id}"><dcterms:title>Lincoln's Gettysburg Address</dcterms:title><dcterms:rights>${rights}</dcterms:rights></pgterms:ebook></rdf:RDF>`;
const check=(a:ScreeningSource=source,b:ExternalGutenbergMetadata=metadata,c:string=rdf(4,"Public domain in the USA."))=>
  screenClassicGutenbergEvidence({source:a,metadata:b,rdf:c});

describe("Seeparah Gutenberg independently verified intake",()=>{
  it("accepts original 19th-century English classic only with two matching rights sources",()=>{
    const result=check();
    expect(result.decision).toBe("verified");
    if(result.decision==="verified"){
      expect(result.deathYear).toBe(1865);
      expect(result.evidence).toContain("https://www.gutenberg.org/ebooks/4");
      expect(result.evidence).toContain("Original first-publication year not independently corroborated");
    }
    expect(SCREEN_MAX_ATTEMPTS).toBe(3);
  });
  it("rejects an RDF for a different Gutenberg ID, rights unknown or copyrighted",()=>{
    expect(check(source,metadata,rdf(5,"Public domain in the USA.")).decision).toBe("hold");
    expect(check(source,metadata,rdf(4,"Copyrighted. Read the license.")).decision).toBe("hold");
    expect(check(source,metadata,"").decision).toBe("hold");
    expect(check(source,{...metadata,copyright:true}).decision).toBe("hold");
    expect(check(source,{...metadata,copyright:null}).decision).toBe("hold");
  });
  it("holds modern authors, named translators, authorship mismatches and mixed-language editions",()=>{
    expect(check(source,{...metadata,authors:[{name:"Lincoln, Abraham",death_year:1965}]}).decision).toBe("hold");
    expect(check(source,{...metadata,translators:[{name:"Modern Translator"}]}).decision).toBe("hold");
    expect(check(source,{...metadata,editors:[{name:"Modern Editor"}]}).decision).toBe("hold");
    expect(check({...source,authors:"Lincoln, Abraham, 1809-1900"}).decision).toBe("hold");
    expect(check({...source,authors:"Lincoln, Abraham, 1809-1865; A Translator, 2001-2025"}).decision).toBe("hold");
    expect(check(source,{...metadata,languages:["en","fr"]}).decision).toBe("hold");
    expect(check({...source,languages:'["fr"]'}).decision).toBe("hold");
    expect(check(source,{...metadata,subjects:["Translations into English"]}).decision).toBe("hold");
  });
  it("never fabricates the original year or accepts a newer work as a classic",()=>{
    expect(check({...source,original_publication_year:2001}).decision).toBe("hold");
    expect(check({...source,original_publication_year:1863}).decision).toBe("verified");
    expect(check({...source,rights_status:"verified"}).decision).toBe("hold");
    expect(check({...source,source_catalog_url:"https://example.com/pg.csv"}).decision).toBe("hold");
    expect(check(source,{...metadata,id:9}).decision).toBe("hold");
  });
  it("normalizes source identity without deleting text or silently accepting distinct titles",()=>{
    expect(normalizeSourceIdentity("Lincoln's\r\nGettysburg Address"))
      .toBe(normalizeSourceIdentity("Lincoln’s Gettysburg Address"));
    expect(normalizeSourceIdentity("Paradise Lost")).not.toBe(normalizeSourceIdentity("Paradise Regained"));
  });
});

const officialRdf=(id:number,rights="Public domain in the USA.",extra="")=>`
<rdf:RDF>
<pgterms:ebook rdf:about="ebooks/${id}">
 <dcterms:title>Lincoln's Gettysburg Address
Given November 19, 1863 on the battlefield near Gettysburg, Pennsylvania, USA</dcterms:title>
 <dcterms:creator><pgterms:agent rdf:about="2009/agents/12">
  <pgterms:name>Lincoln, Abraham</pgterms:name>
  <pgterms:birthdate rdf:datatype="integer">1809</pgterms:birthdate>
  <pgterms:deathdate rdf:datatype="integer">1865</pgterms:deathdate>
 </pgterms:agent></dcterms:creator>
 <dcterms:language><rdf:Description><rdf:value rdf:datatype="string">en</rdf:value></rdf:Description></dcterms:language>
 <dcterms:rights>${rights}</dcterms:rights>
 ${extra}
</pgterms:ebook></rdf:RDF>`;

describe("Gutenberg official RDF fallback when Gutendex is unavailable",()=>{
  it("accepts the exact official RDF and separately collected weekly CSV after independent identity checks",()=>{
    const result=verifyClassicFromOfficialRdf(source,officialRdf(4));
    expect(result.decision).toBe("verified");
    if(result.decision==="verified"){
      expect(result.deathYear).toBe(1865);
      expect(result.evidence).toContain("Gutendex independent mirror unavailable");
      expect(result.evidence).toContain("no year inferred");
      expect(result.evidence).toContain("ebooks/4");
    }
  });
  it("rejects wrong ebook ID, protected edition, modern contributor and translation role",()=>{
    expect(verifyClassicFromOfficialRdf(source,officialRdf(5)).decision).toBe("hold");
    expect(verifyClassicFromOfficialRdf(source,officialRdf(4,"Copyrighted. Read the license.")).decision).toBe("hold");
    expect(verifyClassicFromOfficialRdf(source,officialRdf(4,"Public domain in the USA.",'<marcrel:trl><pgterms:agent><pgterms:name>New Translator</pgterms:name></pgterms:agent></marcrel:trl>')).decision).toBe("hold");
    expect(verifyClassicFromOfficialRdf(source,officialRdf(4,"Public domain in the USA.",'<pgterms:marc250>Modern revised edition</pgterms:marc250>')).decision).toBe("hold");
  });
  it("holds incomplete RDF, false original year, conflicting author, extra language and missing death date",()=>{
    expect(verifyClassicFromOfficialRdf(source,"").decision).toBe("hold");
    expect(verifyClassicFromOfficialRdf({...source,original_publication_year:1950},officialRdf(4)).decision).toBe("hold");
    expect(verifyClassicFromOfficialRdf({...source,authors:"Dickens, Charles, 1812-1870"},officialRdf(4)).decision).toBe("hold");
    expect(verifyClassicFromOfficialRdf(source,officialRdf(4).replace("</pgterms:deathdate>","</pgterms:other>")).decision).toBe("hold");
    expect(verifyClassicFromOfficialRdf(source,officialRdf(4).replace("</pgterms:ebook>","<dcterms:language><rdf:value>fr</rdf:value></dcterms:language></pgterms:ebook>")).decision).toBe("hold");
  });
});
