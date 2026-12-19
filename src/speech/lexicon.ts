// OWNER: Speech team. Small curated word lists for English and French, written for cinecap
// (not copied from any licensed list). Lower-case, apostrophes normalised to ASCII "'".

const words = (s: string): Set<string> => new Set(s.trim().split(/\s+/));

/** Function words: articles, prepositions, pronouns, auxiliaries, conjunctions, fillers. → tier "minor". */
export const MINOR_EN = words(`
a an the this that these those some any each no
of to in on at by for from with about into onto over under than as like via per
up out off down through between after before during without within upon against not
until till since around across behind beyond toward towards near along among
and or but nor so yet if then because while though although unless whether
i me my mine we us our ours you your yours he him his she her hers it its they them their theirs
myself yourself himself herself itself ourselves themselves
who whom whose which what when where why how
is am are was were be been being do does did done have has had having
will would shall should can could may might must
'm 're 's 've 'll 'd n't
i'm i've i'll i'd you're you've you'll you'd he's he'll he'd she's she'll she'd
it's it'll it'd we're we've we'll we'd they're they've they'll they'd
that's there's here's what's who's where's how's let's
isn't aren't wasn't weren't don't doesn't didn't haven't hasn't hadn't
won't wouldn't can't couldn't shouldn't mustn't
there here just also too very quite well oh uh um ah yeah okay ok
gonna wanna gotta kind sort lot
`);

export const MINOR_FR = words(`
le la les l' un une des du de d' au aux
ce cet cette ces c' ça cela ceci
mon ma mes ton ta tes son sa ses notre nos votre vos leur leurs
je j' tu il elle on nous vous ils elles me m' te t' se s' lui y en
moi toi soi eux
qui que qu' quoi dont où lequel laquelle lesquels
à a dans par pour sur sous avec sans chez vers entre contre depuis pendant avant après comme
jusque jusqu' jusqu'à selon malgré parmi envers
et ou mais donc or ni car puis si alors parce lorsque quand
ne n' pas plus
est es suis sommes êtes sont été être était étaient étais sera serait seront
ai as avons avez ont avait avaient avais aura aurait eu avoir
fait faire fais va vais vas vont allez
c'est c'était n'est n'a qu'il qu'elle qu'on j'ai j'avais
euh ben bah hein voilà bon ouais
`);

/** Emphatic / intensifier words: strong key candidates. */
export const EMPHATIC_EN = words(`
never always only every everything nothing anything nobody everyone everybody all none
must absolutely totally completely literally really truly exactly
huge massive tiny best worst first last most least biggest
free
`);

export const EMPHATIC_FR = words(`
jamais toujours seulement vraiment rien personne tout tous toutes chaque
absolument totalement complètement exactement vraie vrai énorme
meilleur meilleure pire premier première dernier dernière gratuit
non oui aucun aucune trop
`);

/**
 * Very common content words: real words, but rarely the one a viewer must see. Lowers their key
 * score. Kept short on purpose; anything not here counts as "rarer".
 */
export const COMMON_EN = words(`
thing things stuff way ways time times day days year years people person man woman guy guys
get got getting go goes going went gone come came coming make made making take took taking
say said says tell told tells telling know knew think thought see saw seen want wanted need needed
give gave put let use used find found work worked call called try tried leave
look looks looked looking seem seems seemed feel feels felt feeling sound sounds become becomes became
keep kept start started help talk talked ask asked show showed mean means meant
good bad new old big small little great right left long high low same different other another
much many more less few lot lots back now today still even again ever already
one two three thing part place point case fact kind sort
something someone anyone somebody anybody
result results problem problems question questions number numbers group system level area
maybe probably pretty actually basically sure
`);

export const COMMON_FR = words(`
chose choses truc trucs fois jour jours an ans année années temps gens homme femme monde
faire dit dire dis disait aller vient venir voir vu vois savoir sais sait penser pense
vouloir veut veux voulais pouvoir peut peux pouvait devoir doit dois falloir faut
prendre prend mettre met donner donne parler parle trouver trouve passer passe rester
sembler semble paraît devenir devient résultat problème question nombre fin côté
bien mal bon bonne grand grande petit petite nouveau nouvelle autre autres même mêmes
beaucoup peu très assez aussi encore déjà maintenant aujourd'hui ici là
un deux trois chose part façon manière moment côté
quelque quelques quelqu'un chaque certains certaine
peut-être juste genre
`);

/**
 * Phrasal-verb particles / stranded prepositions. Normally function words, but at the end of a
 * page right after a content word ("turn against", "give up", "figure out") they carry the stress.
 */
export const PARTICLES = words(`
up out off down back away over through around against along apart together on in about
`);

/** French elided prefixes stripped before scoring ("l'homme" scores as "homme"). */
export const ELISIONS = ["l'", "d'", "j'", "m'", "n'", "s'", "t'", "c'", "qu'", "jusqu'", "lorsqu'", "puisqu'"];

/** Words in sentence-initial position that are never proper nouns even when capitalised. */
export const NOT_PROPER = words(`i i'm i've i'll i'd ok okay`);

/** Spelled-out number words (count as numbers for emphasis). */
export const NUMBER_WORDS = words(`
zero one two three four five six seven eight nine ten eleven twelve thirteen fifteen twenty thirty
forty fifty sixty seventy eighty ninety hundred thousand million millions billion billions percent
half double triple dozen
zéro deux trois quatre cinq six sept huit neuf dix onze douze quinze vingt trente quarante
cinquante soixante cent cents mille million millions milliard milliards pourcent moitié double triple
douzaine
`);

/** Words that open a new phrase: a page may end right before them. */
export const LINKERS = new Set([
  'and', 'but', 'or', 'so', 'because', 'which', 'who', 'that', 'when', 'while', 'where', 'then', 'if',
  'et', 'mais', 'ou', 'donc', 'car', 'qui', 'que', "qu'", 'quand', 'parce', 'puis', 'alors', 'si', 'où',
]);

/** Spoken fillers and discourse markers (phrases, lower-case cores). Shared by grouping and director. */
export const FILLERS_EN = [
  'you know', 'i mean', 'kind of', 'sort of', 'you see', 'i guess', "let's say", 'by the way', 'anyway', 'so yeah',
  'and so', 'or something', 'and stuff', 'like i said', 'to be honest', 'honestly',
];
export const FILLERS_FR = [
  'en fait', 'tu vois', 'vous voyez', 'tu sais', 'vous savez', 'du coup', 'en gros', 'genre', 'bref', 'voilà',
  'disons', 'on va dire', 'je veux dire', 'quoi', 'enfin bref', 'en vrai',
];

const lang2 = (language?: string) => (language ?? '').toLowerCase().slice(0, 2);

/** Fillers for a language; both lists when the language is unknown. */
export function fillersFor(language?: string): string[] {
  const l = lang2(language);
  if (l === 'en') return FILLERS_EN;
  if (l === 'fr') return FILLERS_FR;
  return [...FILLERS_EN, ...FILLERS_FR];
}

/** Which words (by core) are covered by a filler phrase: "and, you know, our" → [f, t, t, f]. */
export function fillerMask(cores: string[], language?: string): boolean[] {
  const mask = cores.map(() => false);
  for (const phrase of fillersFor(language)) {
    const toks = phrase.split(' ');
    for (let s = 0; s + toks.length <= cores.length; s++) {
      if (toks.every((t, k) => cores[s + k] === t)) for (let k = 0; k < toks.length; k++) mask[s + k] = true;
    }
  }
  return mask;
}

/** Function words of a language; EN ∪ FR when the language is unknown. */
export function minorFor(language?: string): Set<string> {
  const l = lang2(language);
  if (l === 'en') return MINOR_EN;
  if (l === 'fr') return MINOR_FR;
  return new Set([...MINOR_EN, ...MINOR_FR]);
}

export function lexiconFor(language: string): { minor: Set<string>; common: Set<string>; emphatic: Set<string> } {
  const lang = language.toLowerCase().slice(0, 2);
  if (lang === 'en') return { minor: MINOR_EN, common: COMMON_EN, emphatic: EMPHATIC_EN };
  if (lang === 'fr') return { minor: MINOR_FR, common: COMMON_FR, emphatic: EMPHATIC_FR };
  return {
    minor: new Set([...MINOR_EN, ...MINOR_FR]),
    common: new Set([...COMMON_EN, ...COMMON_FR]),
    emphatic: new Set([...EMPHATIC_EN, ...EMPHATIC_FR]),
  };
}
