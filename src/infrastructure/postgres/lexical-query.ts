export function fullTextQuery(query:string):string{
 const sourceLines=query.split(/\r?\n/u).filter(line=>line.trim());
 if(sourceLines.length<2||!sourceLines.every(line=>/^\s*[-*+]\s+\S/u.test(line)))return query;
 const lines=sourceLines.map(line=>line.replace(/^\s*[-*+]\s+/u,'').trim());
 return lines.map(term=>term.includes(' ')?`"${term.replaceAll('"','\\"')}"`:term).join(' OR ');
}
