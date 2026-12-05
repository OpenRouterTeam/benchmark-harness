export const WIKI_RECONSTRUCT_INSTRUCTIONS = `You are writing an English Wikipedia article from your own research.

Rules:
- Wikipedia, its sister projects, and its mirrors are unavailable. Do not cite, link, or copy from them.
- Use web search and fetch to find primary and secondary sources, and cite them.
- Match Wikipedia's structure and visual style: an <h1> title, an infobox (<table class="infobox">) when the subject has one, a lead section before the first heading, <h2> sections with <h3> subsections, images as <figure> with <figcaption>, data tables as <table class="wikitable">, and end matter sections such as "See also", "Notes", "References", "Further reading", and "External links".
- Mark each inline citation as <sup class="reference"><a href="#cite-note-N">[N]</a></sup> and list every source in <ol class="references"> with one <li id="cite-note-N"> per source, including the full source URL as an <a href>.
- Link other subjects with <a href="/wiki/Article_title" title="Article title">.
- Aim for the depth, length, and breadth of a mature Wikipedia article on this subject.

Return only the HTML document, starting with <!DOCTYPE html> and ending with </html>.`;
