// Static name set avoids bundling the 54 KB async-languages/prism loader table
// just to check membership; parity is verified by CodeBlock.test.tsx.
const SUPPORTED_PRISM_LANGUAGES: ReadonlySet<string> = new Set(["abap","abnf","actionscript","ada","agda","al","antlr4","apacheconf","apex","apl","applescript","aql","arduino","arff","armasm","arturo","asciidoc","asm6502","asmatmel","aspnet","autohotkey","autoit","avisynth","avroIdl","awk","bash","basic","batch","bbcode","bbj","bicep","birb","bison","bnf","bqn","brainfuck","brightscript","bro","bsl","c","cfscript","chaiscript","cil","cilkc","cilkcpp","clike","clojure","cmake","cobol","coffeescript","concurnas","cooklang","coq","cpp","crystal","csharp","cshtml","csp","css","cssExtras","csv","cue","cypher","d","dart","dataweave","dax","dhall","diff","django","dnsZoneFile","docker","dot","ebnf","editorconfig","eiffel","ejs","elixir","elm","erb","erlang","etlua","excelFormula","factor","falselang","firestoreSecurityRules","flow","fortran","fsharp","ftl","gap","gcode","gdscript","gedcom","gettext","gherkin","git","glsl","gml","gn","go","goModule","gradle","graphql","groovy","haml","handlebars","haskell","haxe","hcl","hlsl","hoon","hpkp","hsts","http","ichigojam","icon","icuMessageFormat","idris","iecst","ignore","inform7","ini","io","j","java","javadoc","javadoclike","javascript","javastacktrace","jexl","jolie","jq","jsExtras","jsTemplates","jsdoc","json","json5","jsonp","jsstacktrace","jsx","julia","keepalived","keyman","kotlin","kumir","kusto","latex","latte","less","lilypond","linkerScript","liquid","lisp","livescript","llvm","log","lolcode","lua","magma","makefile","markdown","markup","markupTemplating","mata","matlab","maxscript","mel","mermaid","metafont","mizar","mongodb","monkey","moonscript","n1ql","n4js","nand2tetrisHdl","naniscript","nasm","neon","nevod","nginx","nim","nix","nsis","objectivec","ocaml","odin","opencl","openqasm","oz","parigp","parser","pascal","pascaligo","pcaxis","peoplecode","perl","php","phpExtras","phpdoc","plantUml","plsql","powerquery","powershell","processing","prolog","promql","properties","protobuf","psl","pug","puppet","pure","purebasic","purescript","python","q","qml","qore","qsharp","r","racket","reason","regex","rego","renpy","rescript","rest","rip","roboconf","robotframework","ruby","rust","sas","sass","scala","scheme","scss","shellSession","smali","smalltalk","smarty","sml","solidity","solutionFile","soy","sparql","splunkSpl","sqf","sql","squirrel","stan","stata","stylus","supercollider","swift","systemd","t4Cs","t4Templating","t4Vb","tap","tcl","textile","toml","tremor","tsx","tt2","turtle","twig","typescript","typoscript","unrealscript","uorazor","uri","v","vala","vbnet","velocity","verilog","vhdl","vim","visualBasic","warpscript","wasm","webIdl","wgsl","wiki","wolfram","wren","xeora","xmlDoc","xojo","xquery","yaml","yang","zig"]);

// Code fences often use a short name for a language (```js, ```py, ```sh).
// The full Prism build resolved those itself. The async build loads each
// grammar by its Prism name the first time a block needs it, so a short name
// is mapped to that name first. Taken from refractor's own alias lists; the
// CodeBlock tests keep the two in step. Aliases of the few grammars the async
// build can't load by name (shell-session, visual-basic and similar) are left
// out: those fences show as plain code.
const ALIASES_BY_LANGUAGE: Record<string, readonly string[]> = {
  antlr4: ["g4"],
  arduino: ["ino"],
  armasm: ["arm-asm"],
  arturo: ["art"],
  asciidoc: ["adoc"],
  avisynth: ["avs"],
  awk: ["gawk"],
  bash: ["sh", "shell"],
  bbcode: ["shortcode"],
  bnf: ["rbnf"],
  bsl: ["oscript"],
  cfscript: ["cfc"],
  cilkc: ["cilk-c"],
  cilkcpp: ["cilk", "cilk-cpp"],
  coffeescript: ["coffee"],
  concurnas: ["conc"],
  csharp: ["cs", "dotnet"],
  cshtml: ["razor"],
  django: ["jinja2"],
  docker: ["dockerfile"],
  dot: ["gv"],
  ejs: ["eta"],
  gettext: ["po"],
  gml: ["gamemakerlanguage"],
  gn: ["gni"],
  handlebars: ["hbs", "mustache"],
  haskell: ["hs"],
  idris: ["idr"],
  ignore: ["gitignore", "hgignore", "npmignore"],
  javascript: ["js"],
  json: ["webmanifest"],
  kotlin: ["kt", "kts"],
  kumir: ["kum"],
  latex: ["context", "tex"],
  lilypond: ["ly"],
  lisp: ["elisp", "emacs", "emacs-lisp"],
  markdown: ["md"],
  markup: ["atom", "html", "mathml", "rss", "ssml", "svg", "xml"],
  moonscript: ["moon"],
  n4js: ["n4jsd"],
  naniscript: ["nani"],
  objectivec: ["objc"],
  openqasm: ["qasm"],
  pascal: ["objectpascal"],
  pcaxis: ["px"],
  peoplecode: ["pcode"],
  powerquery: ["mscript", "pq"],
  purebasic: ["pbfasm"],
  purescript: ["purs"],
  python: ["py"],
  qsharp: ["qs"],
  racket: ["rkt"],
  renpy: ["rpy"],
  rescript: ["res"],
  robotframework: ["robot"],
  ruby: ["rb"],
  sml: ["smlnj"],
  solidity: ["sol"],
  sparql: ["rq"],
  supercollider: ["sclang"],
  tremor: ["trickle", "troy"],
  turtle: ["trig"],
  typescript: ["ts"],
  typoscript: ["tsconfig"],
  unrealscript: ["uc", "uscript"],
  uri: ["url"],
  wolfram: ["mathematica", "nb", "wl"],
  xeora: ["xeoracube"],
  yaml: ["yml"],
};

const LANGUAGE_BY_ALIAS = new Map(
  Object.entries(ALIASES_BY_LANGUAGE).flatMap(([language, aliases]) => aliases.map((alias) => [alias, language] as const)),
);

// The async build's "falselang" loader registers Prism's "false" grammar, so
// the highlighter never finds "falselang" registered. Its fences show as plain
// code.
const REGISTERED_UNDER_ANOTHER_NAME = new Set(["falselang"]);

/**
 * The Prism grammar name for a code fence's language label, or "text" when
 * the async build can't load it. The highlighter loads a language again after
 * every render until that exact name is registered, so a name without its own
 * loader ("constructor" would find Object's) or registered under another name
 * would keep the block rendering for as long as it is on screen.
 */
export function prismLanguage(fence: string): string {
  const name = fence.toLowerCase();
  const language = LANGUAGE_BY_ALIAS.get(name) ?? name;
  return SUPPORTED_PRISM_LANGUAGES.has(language) && !REGISTERED_UNDER_ANOTHER_NAME.has(language) ? language : "text";
}

/** Every short name this maps, for the tests. */
export const PRISM_LANGUAGE_ALIASES: ReadonlyMap<string, string> = LANGUAGE_BY_ALIAS;
