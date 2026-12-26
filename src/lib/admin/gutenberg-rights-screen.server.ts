/**
 * Bounded, continuous Gutenberg rights-evidence screening.
 *
 * Metadata-only discoveries remain UNREVIEWED until this job independently
 * confirms the exact official RDF US rights declaration and the exact-ID
 * Gutendex work/sole-author identity, absence of translators/editors, and
 * a sufficiently old contributor death year for conservative international
 * life+70 considerations. This is evidence-based screening, not a blanket
 * assumption that every Gutenberg entry is free to republish.
 *
 * No false first-publication years are added. An explicitly unknown print
 * year is retained NULL and disclosed in the verified rights statement.
 */
import { getGutenbergAsset, fetchVerifiedGutendexCatalog } from
  "@/lib/admin/gutenberg-fast-import.server";
import { parseGutenbergRdfUsRights } from
  "@/lib/admin/gutenberg-rdf-rights.server";

export const SCREEN_MAX_ATTEMPTS = 3;
const CATALOG_URL = "https://www.gutenberg.org/cache/epub/feeds/pg_catalog.csv";
const SCREEN_SOURCE_SQL = `SELECT gutenberg_id,title,authors,languages,source_type,
    source_catalog_url,original_publication_year,rights_status
  FROM gutenberg_catalog_sources
  WHERE rights_status='unreviewed'
    AND gutenberg_id > ?
    AND source_type='Text'
    AND languages='["en"]'
    AND authors!=''
    AND instr(authors,';')=0
    AND substr(authors,-4) GLOB '1[4-9][0-9][0-9]'
    AND CAST(substr(authors,-4) AS INTEGER) <= 1900
  ORDER BY gutenberg_id LIMIT 1`;

export type ScreeningSource = {
  gutenberg_id: number;
  title: string;
  authors: string;
  languages: string;
  source_type: string;
  source_catalog_url: string;
  rights_status: string;
  original_publication_year: number | null;
};

export type ExternalGutenbergMetadata = {
  id: number;
  title: string;
  copyright: boolean | null;
  media_type: string;
  languages: string[];
  authors: Array<{name:string;death_year:number|null}>;
  editors?: Array<{name:string}>;
  translators?: Array<{name:string}>;
  subjects?: string[];
  formats: Record<string,string>;
};

export type ScreenResult =
  | {decision:"verified";deathYear:number;evidence:string}
  | {decision:"hold";reason:string};

export function normalizeSourceIdentity(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim().replace(/\s+/gu," ");
}

export function screenClassicGutenbergEvidence(input: {
  source: ScreeningSource;
  metadata: ExternalGutenbergMetadata;
  rdf: string;
}): ScreenResult {
  const {source,metadata,rdf}=input;
  const id=source.gutenberg_id;
  if(!Number.isSafeInteger(id)||id<1||id>9_999_999||
     source.rights_status!=="unreviewed" ||
     source.source_catalog_url!==CATALOG_URL ||
     source.source_type!=="Text" || source.languages!=='["en"]') {
    return {decision:"hold",reason:"Source identity not an eligible original English Gutenberg text"};
  }
  const official=parseGutenbergRdfUsRights(rdf,id);
  if(!official || official.copyright!==false) {
    return {decision:"hold",reason:"Matching official Gutenberg RDF does not explicitly verify US public domain"};
  }
  if(metadata.id!==id || metadata.copyright!==false ||
     metadata.media_type!=="Text" ||
     JSON.stringify(metadata.languages)!=='["en"]' ||
     normalizeSourceIdentity(source.title)!==normalizeSourceIdentity(metadata.title)) {
    return {decision:"hold",reason:"Gutendex exact-ID rights, title or language disagree with official catalogue"};
  }
  const a=metadata.authors?.[0];
  const death=a?.death_year;
  if(metadata.authors?.length!==1 || !a?.name ||
     typeof death!=="number" || !Number.isInteger(death) ||
     death<1400 || death>1900 ||
     (metadata.translators?.length??0)>0 || (metadata.editors?.length??0)>0 ||
     !Object.keys(metadata.formats??{}).some(f=>f.startsWith("text/plain"))){
    return {decision:"hold",reason:"Original sole-author death date, text source or contributors need separate review"};
  }
  if(source.authors.includes(";") ||
     /\b(?:translator|illustrator|editor|translated by|adapted by)\b/iu.test(source.authors) ||
     /\b(?:translated by|english translation|translated from|modern edition|adapted by)\b/iu.test(source.title) ||
     (metadata.subjects??[]).some(s=>/\btranslations into english\b|\btranslation from\b/iu.test(s))) {
    return {decision:"hold",reason:"Original-language or contributor rights ambiguous"};
  }
  const csvDeath=Number(source.authors.match(/(1[4-9][0-9]{2})\s*$/u)?.[1]);
  const csvAuthor=source.authors.replace(/,\s*(?:1[4-9]\d{2})\s*-\s*1[4-9]\d{2}\s*$/u,"");
  const csvSurname=normalizeSourceIdentity(csvAuthor.split(",")[0]??"");
  const apiSurname=normalizeSourceIdentity(a.name.split(",")[0]??"");
  if(csvDeath!==death || !csvSurname || csvSurname!==apiSurname) {
    return {decision:"hold",reason:"Official catalogue contributor identity or lifespan does not match Gutendex"};
  }
  if(source.original_publication_year!==null &&
     (!Number.isInteger(source.original_publication_year) ||
      source.original_publication_year<1400 ||
      source.original_publication_year>1900)) {
    return {decision:"hold",reason:"Original publication date is not independently suitable"};
  }
  // The Gutenberg edition's release year is NOT the original print year.
  const printYear=source.original_publication_year===null
    ? "Original first-publication year not independently corroborated; no year inferred."
    : "Existing independently recorded original first-publication year: "+source.original_publication_year+".";
  const evidence=`Exact Gutenberg #${id} independently checked: official Gutenberg RDF declares "${official.rights}" and same-ID Gutendex copyright=false; original English text by single author ${a.name}, whose death year ${death} agrees with Gutenberg catalogue; no translator/editor is recorded. ${printYear} Official source: https://www.gutenberg.org/ebooks/${id}. Gutenberg material requires territory-specific copyright review outside the USA.`;
  return {decision:"verified",deathYear:death,evidence};
}


/** Parse only the exact ebook element of Gutenberg's official RDF.
 * An absent creator/title/lang, any extra contributor role, an unknown
 * entity or a mismatched author MUST hold the book.
 *
 * The official RDF and the weekly CSV are separate Gutenberg records;
 * unlike a third-party Gutendex response this is not a second publisher.
 */
export function verifyClassicFromOfficialRdf(
  source: ScreeningSource,rdf:string,
): ScreenResult {
  const rights=parseGutenbergRdfUsRights(rdf,source.gutenberg_id);
  if(!rights || rights.copyright!==false) {
    return {decision:"hold",reason:"Matching official RDF has no explicit unrestricted US copyright evidence"};
  }
  if(source.rights_status!=="unreviewed"||source.languages!=='["en"]' ||
     source.source_type!=="Text"||source.source_catalog_url!==CATALOG_URL||
     source.authors.includes(";") ||
     /\b(?:translator|illustrator|editor|translated by|adapted by)\b/iu.test(source.authors) ||
     /\b(?:translated by|english translation|translated from|modern edition|adapted by)\b/iu.test(source.title)){
    return {decision:"hold",reason:"Original-language or source catalogue provenance ambiguous"};
  }
  const ebooks=[...rdf.matchAll(/<pgterms:ebook\b([^>]*)>([\s\S]*?)<\/pgterms:ebook\s*>/giu)]
    .filter(match=>Number(/\brdf:about\s*=\s*["']ebooks\/(\d+)["']/iu.exec(match[1]??"")?.[1])===source.gutenberg_id);
  if(ebooks.length!==1){
    return {decision:"hold",reason:"Exact-ID official RDF ebook is missing or duplicated"};
  }
  const xml=ebooks[0]?.[2]??"";
  if(/<marcrel:[a-z]+\b/iu.test(xml)){
    return {decision:"hold",reason:"Additional editor, translator or other contributor appears in official RDF"};
  }
  const decode=(raw:string):string|null=>{
    const replaced=raw.replace(/&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([0-9a-f]+));/giu,
      (_all,named:unknown,decimal:unknown,hex:unknown)=>{
        const entities:Record<string,string>={amp:"&",lt:"<",gt:">",quot:'"',apos:"'"};
        if(typeof named==="string")return entities[named.toLowerCase()]??"";
        const code=typeof hex==="string"?parseInt(hex,16):Number(decimal);
        return Number.isSafeInteger(code)&&code>0&&code<=0x10ffff&&
          !(code>=0xd800&&code<=0xdfff)?String.fromCodePoint(code):"";
      });
    return /&(?:#|[a-z])/iu.test(replaced)?null:replaced.trim();
  };
  const title=decode(/<dcterms:title\b[^>]*>([\s\S]*?)<\/dcterms:title\s*>/iu.exec(xml)?.[1]??"");
  const creators=[...xml.matchAll(/<dcterms:creator\b[^>]*>([\s\S]*?)<\/dcterms:creator\s*>/giu)];
  if(!title||creators.length!==1||normalizeSourceIdentity(title)!==normalizeSourceIdentity(source.title)){
    return {decision:"hold",reason:"Official RDF title or unique original creator missing/mismatched"};
  }
  const creator=creators[0]?.[1]??"";
  const name=decode(/<pgterms:name\b[^>]*>([\s\S]*?)<\/pgterms:name\s*>/iu.exec(creator)?.[1]??"");
  const yearText=/<pgterms:deathdate\b[^>]*>(\d{4})<\/pgterms:deathdate\s*>/iu.exec(creator)?.[1];
  const death=Number(yearText);
  const csvDeath=Number(source.authors.match(/(1[4-9][0-9]{2})\s*$/u)?.[1]);
  const csvAuthor=source.authors.replace(/,\s*(?:1[4-9]\d{2})\s*-\s*1[4-9]\d{2}\s*$/u,"");
  if(!name||!Number.isInteger(death)||death<1400||death>1900||
     csvDeath!==death||
     normalizeSourceIdentity(csvAuthor.split(",")[0]??"")!==
       normalizeSourceIdentity(name.split(",")[0]??"")){
    return {decision:"hold",reason:"Official RDF original author or death year differs from historical catalogue"};
  }
  const langs=[...xml.matchAll(/<dcterms:language\b[^>]*>([\s\S]*?)<\/dcterms:language\s*>/giu)];
  if(langs.length!==1 || !/<rdf:value\b[^>]*>en<\/rdf:value\s*>/iu.test(langs[0]?.[1]??"")){
    return {decision:"hold",reason:"Official RDF is not a single-language English source"};
  }
  if(source.original_publication_year!==null &&
     (!Number.isInteger(source.original_publication_year) ||
      source.original_publication_year<1400 ||
      source.original_publication_year>1900)){
    return {decision:"hold",reason:"Unverified modern source publication year"};
  }
  const editionNote=xml.match(/<pgterms:marc250\b[^>]*>([\s\S]*?)<\/pgterms:marc250\s*>/iu)?.[1]??"";
  if(/modern|revised|translated|translation|adapted/iu.test(editionNote)){
    return {decision:"hold",reason:"Official RDF edition note describes a changed/modern edition"};
  }
  const yearNote=source.original_publication_year===null
    ? "Original first-publication year not independently corroborated; no year inferred."
    : "Independently recorded original first-publication year: "+source.original_publication_year+".";
  return {decision:"verified",deathYear:death,
    evidence:`Official Gutenberg exact-ID RDF for ebook #${source.gutenberg_id} declares ${rights.rights} and identifies original author ${name} (died ${death}); identity, title, English language and death year match Gutenberg's separately collected official weekly CSV catalogue. No translator/editor contribution is recorded. Gutendex independent mirror unavailable at screening time; full original-source text and SHA-256 must be verified by R2/D1 publisher before publication. ${yearNote} Original: https://www.gutenberg.org/ebooks/${source.gutenberg_id}. Outside-US redistribution rights may differ.`};
}

type DBStatement = {
  bind(...args:Array<string|number|null>):DBStatement;
  first<T=unknown>():Promise<T|null>;
};
type ScreeningDB = {
  prepare(sql:string):DBStatement;
  batch(stmts:DBStatement[]):Promise<Array<{success:boolean;meta?:{changes?:number}}>>;
};
type Env = {SEEPARAH_GUTENBERG_CATALOG?:ScreeningDB};
type ScreenState = {last_screened_id:number;paused:number};
type Attempts = {attempts:number};

async function commitReview(
  db:ScreeningDB,
  source:ScreeningSource,
  outcome:ScreenResult,
  attempt:number,
  advance:boolean,
):Promise<void>{
  const id=source.gutenberg_id;
  const reviewed=outcome.decision==="verified";
  const info=reviewed?outcome.evidence:outcome.reason;
  const decision=advance?outcome.decision:"retry";
  const cursorSql=advance
    ? `UPDATE gutenberg_rights_screen_state SET
         last_screened_id=MAX(last_screened_id,?),
         verified_count=verified_count+?,
         held_count=held_count+?,
         updated_at=CURRENT_TIMESTAMP,last_error=NULL WHERE id=1 AND paused=0`
    : `UPDATE gutenberg_rights_screen_state SET
         retry_count=retry_count+1,updated_at=CURRENT_TIMESTAMP,
         last_error=? WHERE id=1 AND paused=0`;
  const checkpoint=advance
    ? db.prepare(cursorSql).bind(id,reviewed?1:0,reviewed?0:1)
    : db.prepare(cursorSql).bind(info.slice(0,200));
  const inserts=[
    db.prepare(`INSERT INTO gutenberg_rights_screen_reviews
      (gutenberg_id,decision,evidence,reason,attempts,reviewed_at)
      VALUES (?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(gutenberg_id) DO UPDATE SET
        decision=excluded.decision,evidence=excluded.evidence,
        reason=excluded.reason,attempts=excluded.attempts,
        reviewed_at=excluded.reviewed_at`)
      .bind(id,decision,reviewed?outcome.evidence:null,
        reviewed?null:outcome.reason,attempt),
    checkpoint,
  ];
  if(reviewed){
    // Source and checkpoint move to the verified state in a single D1 batch.
    inserts.push(db.prepare(`UPDATE gutenberg_catalog_sources SET
      rights_status='verified',rights_evidence=?,author_death_year=?,
      reviewed_at=CURRENT_TIMESTAMP
      WHERE gutenberg_id=? AND rights_status='unreviewed'`)
      .bind(outcome.evidence,outcome.deathYear,id));
    inserts.push(db.prepare(`INSERT INTO gutenberg_d1_import_attempts
      (gutenberg_id,attempt_count,status)
      SELECT gutenberg_id,0,'queued' FROM gutenberg_catalog_sources
      WHERE gutenberg_id=? AND rights_status='verified'
      ON CONFLICT(gutenberg_id) DO NOTHING`).bind(id));
  }else if(advance){
    inserts.push(db.prepare(`UPDATE gutenberg_catalog_sources SET
      rights_status='hold',rights_evidence=?,reviewed_at=CURRENT_TIMESTAMP
      WHERE gutenberg_id=? AND rights_status='unreviewed'`)
      .bind(outcome.reason,id));
  }
  const results=await db.batch(inserts);
  if(results.length!==inserts.length || results.some(x=>!x.success)){
    throw new Error("D1 rights review atomic checkpoint failed");
  }
}

/** Evaluates one classic work, or returns idle while the publisher catches up.
 * A transient network error receives up to three attempts; no silent skips.
 */
export async function screenOneGutenbergSource(
  env:unknown,
):Promise<"not_configured"|"paused"|"idle"|"verified"|"held"|"retry">{
  const db=(env as Env|null)?.SEEPARAH_GUTENBERG_CATALOG;
  if(!db)return "not_configured";
  const state=await db.prepare(`SELECT last_screened_id,paused
    FROM gutenberg_rights_screen_state WHERE id=1`).first<ScreenState>();
  if(!state || !Number.isSafeInteger(state.last_screened_id) ||
      (state.paused!==0 && state.paused!==1)){
    throw new Error("D1 Gutenberg rights-screen checkpoint missing/invalid");
  }
  if(state.paused===1)return "paused";
  const source=await db.prepare(SCREEN_SOURCE_SQL)
    .bind(state.last_screened_id).first<ScreeningSource>();
  if(!source){
    // Scan only historically plausible original English titles.
    const changes=await db.batch([db.prepare(`UPDATE gutenberg_rights_screen_state
      SET paused=1,updated_at=CURRENT_TIMESTAMP,
        last_error='eligible_catalogue_scan_complete' WHERE id=1`)]);
    if(changes.some(x=>!x.success))throw new Error("D1 screen completion checkpoint failed");
    return "idle";
  }
  const id=source.gutenberg_id;
  const old=await db.prepare(`SELECT attempts
    FROM gutenberg_rights_screen_reviews WHERE gutenberg_id=?`)
    .bind(id).first<Attempts>();
  const attempts=(old?.attempts??0)+1;
  try{
    // Gutendex is an external third-party index and may time out for days.
    // In that case, continue ONLY if a strictly parsed official Gutenberg
    // exact-ID RDF independently matches the official weekly CSV evidence.
    // Both reads are bounded to this single candidate per cron invocation.
    const [metaResult,rdfResult]=await Promise.allSettled([
      fetchVerifiedGutendexCatalog(id),
      getGutenbergAsset(id,"pg"+id+".rdf",768*1024),
    ]);
    if(rdfResult.status!=="fulfilled") {
      throw new Error("Official Gutenberg exact-ID RDF unavailable");
    }
    const rdf=new TextDecoder("utf-8",{fatal:true}).decode(rdfResult.value);
    const result=metaResult.status==="fulfilled"
      ? screenClassicGutenbergEvidence({source,metadata:metaResult.value,rdf})
      : verifyClassicFromOfficialRdf(source,rdf);
    await commitReview(db,source,result,attempts,true);
    if(result.decision==="verified"){
      console.log("[gutenberg-rights-screen] source verified",id);
      return "verified";
    }
    console.log("[gutenberg-rights-screen] held uncertain source",id,result.reason);
    return "held";
  }catch(error){
    const reason=(error instanceof Error?error.message:String(error)).slice(0,180);
    await commitReview(db,source,
      {decision:"hold",reason:"External verification unavailable: "+reason},
      attempts,attempts>=SCREEN_MAX_ATTEMPTS);
    console.warn("[gutenberg-rights-screen] source retry/hold",id,attempts,reason);
    return attempts>=SCREEN_MAX_ATTEMPTS?"held":"retry";
  }
}
