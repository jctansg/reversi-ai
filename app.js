/*
 * Reversi AI — game + application logic
 *
 * ES module. Imports { t, applyStaticI18n } from ./i18n.js and translates the
 * static markup on boot. All user-facing strings go through t(); AI prompt
 * and system strings intentionally remain English.
 *
 * Game: full reversi rules on an 8×8 board —
 * legal move generation, disc flipping, passes, most-discs scoring — plus a
 * negamax search with a positional square table as the built-in offline
 * opponent. Playable offline against the built-in engine.
 *
 * Optional AI opponent via any OpenAI-compatible chat-completions endpoint
 * (BYOK — bring your own key); every AI move is validated against the legal
 * move list before being applied, with up to three re-asks on illegal replies.
 * Storage: localStorage key 'reversi-ai' (kept for save compatibility).
 */

import { t, applyStaticI18n } from './i18n.js';
const AI_LANG_NAME={en:'English',zh:'Chinese',hi:'Hindi',es:'Spanish',fr:'French',id:'Indonesian',pt:'Portuguese',ru:'Russian',ar:'Arabic',ja:'Japanese',ko:'Korean',vn:'Vietnamese'}[(document.documentElement.lang||'en').slice(0,2).toLowerCase()]||'English';
const AI_LANG_NOTE='\nWrite the "thought" field in '+AI_LANG_NAME+'.';


applyStaticI18n();

(function(){
'use strict';

/* ===== RULES START ===== */
const N=8;
const FILES='abcdefgh';
const DIRS=[[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
const MATE=1000000;

/* positional value of a square (corners and steady edges are gold) */
const W=[
  120,-24, 20,  8,  8, 20,-24,120,
  -24,-56, -8, -6, -6, -8,-56,-24,
   20, -8,  4,  2,  2,  4, -8, 20,
    8, -6,  2,  1,  1,  2, -6,  8,
    8, -6,  2,  1,  1,  2, -6,  8,
   20, -8,  4,  2,  2,  4, -8, 20,
  -24,-56, -8, -6, -6, -8,-56,-24,
  120,-24, 20,  8,  8, 20,-24,120
];

/** Opponent colour of `c`. @param {string} c - 'white' or 'black' @returns {string} */
function other(c){ return c==='white'?'black':'white'; }
/** @param {number} x @param {number} y @returns {boolean} whether (x,y) is inside the N×N board */
function onBoard(x,y){ return x>=0&&x<N&&y>=0&&y<N; }
/** Algebraic name of square index (e.g. 27 → 'd4'). @param {number} i @returns {string} */
function squareName(i){ return FILES[i%N]+(N-((i/N)|0)); }
/** Inverse of squareName. @param {string} s - e.g. 'd4' @returns {number} square index */
function squareIndex(s){ return (N-Number(s[1]))*N+FILES.indexOf(s[0]); }
/** @param {string} c @returns {string} translated colour name */
function colorName(c){ return c==='white'?t('color.white'):t('color.black'); }

/**
 * Fresh game state: empty board with the standard centre 2×2
 * (black on d5/e4, white on d4/e5), black to move, no passes yet.
 * @returns {{cells:(string|null)[],turn:string,passes:number}}
 */
function initialState(){
  const cells=new Array(N*N).fill(null);
  cells[3*N+3]='black';   /* d5 */
  cells[4*N+4]='black';   /* e4 */
  cells[4*N+3]='white';   /* d4 */
  cells[3*N+4]='white';   /* e5 */
  return {cells:cells,turn:'black',passes:0};
}

/**
 * Indices of the opponent discs a disc of `color` on square i would trap.
 * A direction counts only when opponent discs end at one of your own discs.
 * @param {(string|null)[]} cells - flat N*N board array
 * @param {number} i - candidate square index
 * @param {string} color - 'white' or 'black'
 * @returns {number[]} square indices that would flip (empty if illegal/occupied)
 */
function flipsFor(cells,i,color){
  if(cells[i]) return [];
  const out=[];
  const x0=i%N, y0=(i/N)|0;
  for(let d=0;d<8;d++){
    const dx=DIRS[d][0], dy=DIRS[d][1];
    let x=x0+dx, y=y0+dy;
    const line=[];
    while(onBoard(x,y)){
      const j=y*N+x, c=cells[j];
      if(!c) break;
      if(c===color){
        if(line.length) out.push.apply(out,line);
        break;
      }
      line.push(j);
      x+=dx; y+=dy;
    }
  }
  return out;
}

/**
 * All legal moves for the side to move.
 * @param {{cells:(string|null)[],turn:string}} st
 * @returns {{to:number,flips:number[]}[]} one entry per legal destination
 */
function legalMoves(st){
  const out=[];
  for(let i=0;i<N*N;i++){
    const flips=flipsFor(st.cells,i,st.turn);
    if(flips.length) out.push({to:i,flips:flips});
  }
  return out;
}

/**
 * Mutates st: places mover's disc, flips trapped discs, passes the turn.
 * @param {{cells:(string|null)[],turn:string}} st
 * @param {{to:number,flips:number[]}} mv - from legalMoves()
 * @returns {function():void} undo closure restoring cells and turn (used by search & undo)
 */
function applyMove(st,mv){
  const mover=st.turn;
  st.cells[mv.to]=mover;
  for(let k=0;k<mv.flips.length;k++) st.cells[mv.flips[k]]=mover;
  st.turn=other(mover);
  /**
   * Restore the board and turn to before applyMove ran.
   * @returns {void}
   */
  return function undo(){
    st.cells[mv.to]=null;
    for(let k=0;k<mv.flips.length;k++) st.cells[mv.flips[k]]=other(mover);
    st.turn=mover;
  };
}

/**
 * Disc counts for both colours plus empty squares.
 * @param {{cells:(string|null)[]}} st
 * @returns {{white:number,black:number,empty:number}}
 */
function counts(st){
  let w=0,b=0,e=0;
  for(let i=0;i<N*N;i++){
    const c=st.cells[i];
    if(c==='white') w++;
    else if(c==='black') b++;
    else e++;
  }
  return {white:w,black:b,empty:e};
}

/**
 * Whether `color` has at least one legal move; temporarily swaps st.turn.
 * @param {{cells:(string|null)[],turn:string}} st
 * @param {string} color - 'white' or 'black'
 * @returns {boolean}
 */
function hasMoveFor(st,color){
  const save=st.turn;
  st.turn=color;
  const any=legalMoves(st).length>0;
  st.turn=save;
  return any;
}

/**
 * Compact move label for logs/prompts, e.g. 'd3' or 'd3+4'.
 * @param {{to:number,flips:number[]}} mv
 * @returns {string}
 */
function moveText(mv){
  return squareName(mv.to)+(mv.flips.length>1?'+'+mv.flips.length:'');
}

/**
 * Static board evaluation from the side to move's perspective:
 * positional table values plus a disc-count term that grows as
 * the board fills (disc margin is decisive endgame).
 * @param {{cells:(string|null)[],turn:string}} st
 * @returns {number} higher is better for st.turn
 */
function evaluate(st){
  const c=counts(st);
  let score=0;
  for(let i=0;i<N*N;i++){
    const v=st.cells[i];
    if(!v) continue;
    score += v==='white' ? W[i] : -W[i];
  }
  const discDiff=c.white-c.black;
  /* Disc count matters little early, but becomes decisive once few squares remain. */
  score += discDiff * (c.empty<=10 ? 6 : 1);
  return st.turn==='white' ? score : -score;
}

/**
 * Negamax with alpha-beta pruning and pass handling.
 * Passes cost no depth; game-over returns the disc-margin score.
 * Aborts early (returns a heuristic eval) once ctx.deadline passes —
 * checked every 64 nodes to keep the overhead negligible.
 * @param {{cells:(string|null)[],turn:string}} st
 * @param {number} depth - plies remaining
 * @param {number} alpha @param {number} beta
 * @param {{nodes:number,stop:boolean,deadline:number}} ctx - shared search context
 * @param {number} ply - current ply (unused by logic, kept for debugging)
 * @returns {number} score from st.turn's perspective
 */
function negamax(st,depth,alpha,beta,ctx,ply){
  ctx.nodes++;
  if((ctx.nodes&63)===0 && performance.now()>ctx.deadline){ ctx.stop=true; return evaluate(st); }
  const moves=legalMoves(st);
  if(!moves.length){
    /* Game over only when neither side can move; otherwise pass without spending depth. */
    if(!hasMoveFor(st,other(st.turn))){
      const c=counts(st);
      const diff=c.white-c.black;
      /* Disc margin decides at the end; 1000 keeps it above positional noise. */
      return (st.turn==='white'?diff:-diff)*1000;
    }
    if(depth<=0) return evaluate(st);
    const save=st.turn;
    st.turn=other(save);
    const sc=-negamax(st,depth,-beta,-alpha,ctx,ply+1);
    st.turn=save;
    return sc;
  }
  if(depth<=0) return evaluate(st);
  let best=-Infinity;
  for(let k=0;k<moves.length;k++){
    const undo=applyMove(st,moves[k]);
    const sc=-negamax(st,depth-1,-beta,-alpha,ctx,ply+1);
    undo();
    if(ctx.stop) break;
    if(sc>best) best=sc;
    if(best>alpha) alpha=best;
    if(alpha>=beta) break;
  }
  return best;
}

/**
 * Iterative-deepening search for the built-in engine.
 * Re-searches root moves at increasing depths until budgetMs elapses;
 * root moves are tried in a heuristic order (more flips, worse squares first).
 * @param {{cells:(string|null)[],turn:string}} st
 * @param {number} [budgetMs=700] - wall-clock budget
 * @returns {{to:number,flips:number[]}|null} best root move, or null if none
 */
function searchMove(st,budgetMs){
  const rootMoves=legalMoves(st);
  if(!rootMoves.length) return null;
  /* Prefer flips and bad squares first; search still checks every root move. */
  rootMoves.sort(function(a,b){ return (b.flips.length-W[b.to])-(a.flips.length-W[a.to]); });
  const ctx={nodes:0,stop:false,deadline:performance.now()+(budgetMs||700)};
  let best=rootMoves[0];
  for(let depth=1;depth<=8;depth++){
    let iterBest=null, iterScore=-Infinity, alpha=-Infinity;
    for(let k=0;k<rootMoves.length;k++){
      const undo=applyMove(st,rootMoves[k]);
      const sc=-negamax(st,depth-1,-Infinity,-alpha,ctx,1);
      undo();
      if(ctx.stop) break;
      if(sc>iterScore){ iterScore=sc; iterBest=rootMoves[k]; }
      if(sc>alpha) alpha=sc;
    }
    if(iterBest && !ctx.stop) best=iterBest;
    if(ctx.stop || performance.now()>ctx.deadline) break;
  }
  return best;
}
/* ===== RULES END ===== */

/* ------------------------------------------------------------------ *
 * Config (same conventions as the other aikit tools)
 * ------------------------------------------------------------------ */
/** @param {string} s - CSS selector @param {ParentNode} [r=document] - scope @returns {Element|null} first match */
const $=(s,r)=>(r||document).querySelector(s);
/** @param {string} s - CSS selector @param {ParentNode} [r=document] - scope @returns {Element[]} all matches */
const $$=(s,r)=>Array.from((r||document).querySelectorAll(s));
/** Escape a string for safe insertion into HTML text/attributes. @param {*} s @returns {string} */
const esc=s=>String(s==null?'':s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
/** @param {number} ms @returns {Promise<void>} resolves after ms milliseconds */
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

const LS_KEY='reversi-ai';
const DEFAULT_CFG={baseUrl:'',apiKey:'',model:'',temperature:0.3,undoAi:false};
const S={cfg:Object.assign({},DEFAULT_CFG)};

/** Persist S.cfg to localStorage; silently ignored when storage is unavailable. @returns {void} */
function saveCfg(){ try{ localStorage.setItem(LS_KEY,JSON.stringify({cfg:S.cfg})); }catch(e){} }
/** Load saved config into S.cfg, merged over DEFAULT_CFG. Corrupt/missing data is ignored. @returns {void} */
function loadCfg(){
  let d=null;
  try{ d=JSON.parse(localStorage.getItem(LS_KEY)||'null'); }catch(e){ d=null; }
  if(d && d.cfg) S.cfg=Object.assign({},DEFAULT_CFG,d.cfg);
}
/**
 * Whether the configured endpoint can drive the model opponent:
 * needs base URL + model id, and either an API key or a non-OpenAI
 * endpoint (OpenAI's hosted API always requires a key).
 * @returns {boolean}
 */
function modelReady(){
  /* Custom endpoints may be keyless; OpenAI's hosted API requires a key. */
  const c=S.cfg;
  if(!String(c.baseUrl||'').trim() || !String(c.model||'').trim()) return false;
  if(c.apiKey && c.apiKey.trim()) return true;
  return !/api\.openai\.com/i.test(c.baseUrl);
}
/**
 * Normalize a user-entered base URL into a chat-completions endpoint:
 * strips whitespace/trailing slashes and appends /chat/completions
 * (or /v1/chat/completions) unless already present.
 * @param {string} raw
 * @returns {string} resolved URL, or '' for empty input
 */
function resolveEndpoint(raw){
  let u=String(raw||'').trim().replace(/\s+/g,'');
  if(!u) return '';
  u=u.replace(/\/+$/,'');
  if(/\/chat\/completions$/i.test(u)) return u;
  if(/\/v\d+[a-z0-9]*$/i.test(u)) return u+'/chat/completions';
  return u+'/v1/chat/completions';
}
/** @returns {string} URL of the endpoint's /models listing (for the model picker) */
function modelsEndpoint(){ return resolveEndpoint(S.cfg.baseUrl).replace(/\/chat\/completions$/i,'')+'/models'; }
/**
 * Headers for API calls: JSON content type plus Bearer auth when a key is set.
 * @param {{apiKey?:string}} cfg
 * @returns {Object<string,string>}
 */
function authHeaders(cfg){
  const h={'Content-Type':'application/json'};
  if(cfg.apiKey && cfg.apiKey.trim()) h.Authorization='Bearer '+cfg.apiKey.trim();
  return h;
}
/**
 * Turn a fetch failure into a localized, user-readable message.
 * @param {*} err - fetch rejection or Error with .status
 * @returns {string}
 */
function describeFetchError(err){
  if(err && err.name==='AbortError') return t('err.timeout');
  if(err && err.status) return err.message;
  if(err instanceof TypeError) return t('err.unreachable');
  return (err && err.message) || t('err.generic');
}

/**
 * POST a chat-completions request to the configured endpoint.
 * Aborts after 25s; throws localized Error on network/HTTP/JSON failures.
 * @param {{role:string,content:string}[]} messages
 * @param {{temperature?:number,maxTokens?:number}} [opts]
 * @returns {Promise<string>} assistant reply text
 * @throws {Error} with a translated message when the request fails
 */
async function chat(messages,opts){
  opts=opts||{};
  const url=resolveEndpoint(S.cfg.baseUrl);
  if(!url) throw new Error(t('err.noEndpoint'));
  const body={
    model:S.cfg.model,
    messages:messages,
    temperature: opts.temperature!=null ? opts.temperature : Number(S.cfg.temperature),
    max_tokens: opts.maxTokens || 220,
    stream:false
  };
  const ctrl=typeof AbortController!=='undefined' ? new AbortController() : null;
  const timer=ctrl ? setTimeout(function(){ ctrl.abort(); },25000) : null;
  let res;
  try{
    res=await fetch(url,{method:'POST',headers:authHeaders(S.cfg),body:JSON.stringify(body),signal:ctrl?ctrl.signal:undefined});
  }catch(err){
    if(timer) clearTimeout(timer);
    throw new Error(describeFetchError(err));
  }
  if(timer) clearTimeout(timer);
  if(!res.ok){
    let detail='';
    try{
      const txt=await res.text();
      try{
        const j=JSON.parse(txt);
        detail=(j && j.error && (j.error.message||j.error)) || j.message || '';
      }catch(e2){ detail=txt; }
    }catch(e3){}
    const err=new Error(t('err.requestFailed',{status:res.status})+(detail?': '+String(detail).slice(0,240):''));
    err.status=res.status;
    throw err;
  }
  let data;
  try{ data=await res.json(); }
  catch(e4){ throw new Error(t('err.notJson')); }
  const msg=data && data.choices && data.choices[0] && data.choices[0].message;
  let content=msg ? msg.content : '';
  if(Array.isArray(content)) content=content.map(c=>(c && (c.text||c.content)) || '').join('');
  content=String(content||'').trim();
  if(!content) throw new Error(t('err.emptyReply'));
  return content;
}

/* ------------------------------------------------------------------ *
 * Game state
 * ------------------------------------------------------------------ */
const G={
  st:initialState(),
  player:'black',
  started:false,
  over:false,
  winner:null,
  last:-1,
  moves:[],
  thinking:false,
  note:'',
  thought:''
};

let aiTimer=null;
const discCache=new Array(N*N).fill(null);

/** @param {number} i - square index @returns {{x:number,y:number}} board coordinates */
function disp(i){ return {x:i%N,y:(i/N)|0}; }

/* ------------------------------------------------------------------ *
 * Board furniture
 * ------------------------------------------------------------------ */
/**
 * Build the 8×8 grid of .sq cells (plus rank/file coordinates)
 * inside #squares and repaint the initial position.
 * @returns {void}
 */
function drawSquares(){
  $('#board').style.setProperty('--n',String(N));
  const host=$('#squares');
  const parts=[];
  for(let y=0;y<N;y++){
    for(let x=0;x<N;x++){
      let coords='';
      if(y===N-1) coords+='<span class="coord file">'+FILES[x]+'</span>';
      if(x===0) coords+='<span class="coord rank">'+(N-y)+'</span>';
      parts.push('<div class="sq" data-i="'+(y*N+x)+'">'+coords+'</div>');
    }
  }
  host.innerHTML=parts.join('');
  parseCacheClear();
  renderPieces();
}

/** Drop all cached disc elements; called after the grid is rebuilt. @returns {void} */
function parseCacheClear(){ for(let i=0;i<N*N;i++) discCache[i]=null; }

/**
 * Sync DOM disc elements with st.cells, reusing cached elements:
 * adds discs where needed, flips on colour change, removes empties.
 * @returns {void}
 */
function renderPieces(){
  const cells=$('#squares').children;
  const st=G.st;
  for(let i=0;i<N*N;i++){
    const sq=cells[i];
    if(!sq) continue;
    const p=st.cells[i];
    let d=discCache[i];
    if(p){
      if(!d){
        d=document.createElement('span');
        d.className='disc '+p+' place';
        sq.appendChild(d);
        discCache[i]=d;
      }else if(!d.classList.contains(p)){
        d.className='disc '+p+' flip';
      }
    }else if(d){
      if(d.parentNode) d.parentNode.removeChild(d);
      discCache[i]=null;
    }
  }
}

/**
 * Repaint the last-move marker and legal-move dots.
 * Legal hints are only shown on the human's turn while the game runs.
 * @returns {void}
 */
function renderHints(){
  const shade=[];
  if(G.started && G.last>=0){
    const d=disp(G.last);
    shade.push('<i class="mk last" style="--x:'+d.x+';--y:'+d.y+'"></i>');
  }
  const cells=$('#squares').children;
  for(let i=0;i<N*N;i++) if(cells[i]) cells[i].classList.remove('play');
  const hints=[];
  const active=G.started && !G.over && !G.thinking && G.st.turn===G.player;
  if(active){
    const legal=legalMoves(G.st);
    for(let k=0;k<legal.length;k++){
      const d=disp(legal[k].to);
      hints.push('<i class="mk dot" style="--x:'+d.x+';--y:'+d.y+'"></i>');
      cells[legal[k].to].classList.add('play');
    }
  }
  $('#shade').innerHTML=shade.join('');
  $('#hints').innerHTML=hints.join('');
}

/**
 * Repaint turn chip, score bar, hint line, AI thought panel,
 * and the undo button's enabled state from G.
 * @returns {void}
 */
function renderStatus(){
  const dot=$('#turnDot'), chip=$('#turnChip'), sub=$('#turnSub');
  const c=counts(G.st);
  const total=c.white+c.black;

  if(!G.started){
    chip.textContent=t('status.ready');
    sub.textContent=t('status.choose');
    dot.className='turnDot';
  }else if(G.over){
    chip.textContent = G.winner ? (G.winner===G.player?t('result.youWin'):t('result.aiWin')) : t('result.draw');
    sub.textContent = c.black+' – '+c.white;
    dot.className='turnDot done';
  }else{
    const yours=G.st.turn===G.player;
    chip.textContent=yours ? t('status.yourMove') : (G.thinking?t('status.aiThinking'):t('status.aiToMove'));
    sub.textContent=colorName(G.st.turn)+' · '+c.black+'–'+c.white;
    dot.className='turnDot '+(G.st.turn==='white'?'white':'black')+(G.thinking?' thinking':'');
  }

  $('#scoreBlack').textContent=c.black;
  $('#scoreWhite').textContent=c.white;
  $('#scoreFill').style.width=(total?Math.round(c.white/total*100):50)+'%';

  const active=G.started && !G.over && !G.thinking && G.st.turn===G.player;
  $('#moveBadge').hidden=!active;

  $('#hintLine').textContent = !G.started
    ? t('hint.legal')
    : (G.over ? t('hint.over')
      : (G.thinking ? t('hint.validating')
        : (active ? t('hint.tapPlace') : t('hint.aiChoosing'))));

  const thought=$('#thought');
  if(G.note){
    thought.hidden=false;
    thought.innerHTML='<b>AI</b>'+esc(G.note);
  }else if(G.thought && G.started && !G.over){
    thought.hidden=false;
    thought.innerHTML='<b>AI</b>'+esc(G.thought);
  }else{
    thought.hidden=true;
    thought.textContent='';
  }

  $('#undoBtn').disabled=!G.moves.length || G.thinking;
}

/** Move-log glyph per colour. @param {string} c @returns {string} */
function glyph(c){ return c==='white'?'◉':'●'; }

/**
 * Rebuild the move list as two-column rows and scroll it to the bottom.
 * @returns {void}
 */
function renderLog(){
  const list=$('#moveList');
  if(!G.moves.length){
    list.innerHTML='<li class="mvEmpty">'+esc(t('moves.empty'))+'</li>';
  }else{
    const rows=[];
    for(let k=0;k<G.moves.length;k+=2){
      const a=G.moves[k], b=G.moves[k+1];
      rows.push('<li class="mv"><span class="mvNo">'+(k/2+1)+'.</span>'
        +'<span class="mvGlyph '+a.color+'">'+glyph(a.color)+'</span>'
        +'<span class="mvTxt'+(a.pass?' pass':'')+'">'+esc(a.text)+(a.note?' <span class="mvNote">'+esc(a.note)+'</span>':'')+'</span>'
        +(b ? '<span class="mvGlyph '+b.color+'">'+glyph(b.color)+'</span><span class="mvTxt'+(b.pass?' pass':'')+'">'+esc(b.text)+(b.note?' <span class="mvNote">'+esc(b.note)+'</span>':'')+'</span>' : '<span class="mvTxt"></span>')
        +'</li>');
    }
    list.innerHTML=rows.join('');
    list.scrollTop=list.scrollHeight;
  }
  $('#moveCount').textContent=G.moves.length;
}

/** Repaint everything: discs, hints, status panel, and move log. @returns {void} */
function renderAll(){
  renderPieces();
  renderHints();
  renderStatus();
  renderLog();
}

/* ------------------------------------------------------------------ *
 * Moves
 * ------------------------------------------------------------------ */
/**
 * Briefly mark square i as an invalid tap (shake/highlight CSS class).
 * The forced reflow restarts the CSS animation on repeat clicks.
 * @param {number} i - square index
 * @returns {void}
 */
function flashBad(i){
  const sq=$('#squares').children[i];
  if(!sq) return;
  sq.classList.remove('bad');
  void sq.offsetWidth;
  sq.classList.add('bad');
  setTimeout(function(){ sq.classList.remove('bad'); },400);
}

/**
 * Handle a human tap on square i: validate and commit the move,
 * or flash/toast on an illegal attempt. No-op unless it is the
 * player's turn with the game running.
 * @param {number} i - square index
 * @returns {void}
 */
function attemptPlace(i){
  if(!G.started || G.over || G.thinking || G.st.turn!==G.player) return;
  if(G.st.cells[i]){ toast(t('toast.taken')); flashBad(i); return; }
  /* One destination can only have one legal move, so matching `to` is enough. */
  const mv=legalMoves(G.st).filter(function(m){ return m.to===i; })[0];
  if(!mv){
    flashBad(i);
    toast(t('toast.illegal'));
    return;
  }
  commitMove(mv);
}

/**
 * Apply a move to the board and log it (with an undo closure),
 * then advance the turn — passing or ending the game if needed.
 * @param {{to:number,flips:number[]}} mv
 * @returns {void}
 */
function commitMove(mv){
  const st=G.st;
  const color=st.turn;
  const undo=applyMove(st,mv);
  G.moves.push({
    text:squareName(mv.to),
    note:mv.flips.length?'+'+mv.flips.length:'',
    color:color,
    undo:undo
  });
  G.last=mv.to;
  G.note='';
  renderAll();
  finishTurn();
}

/**
 * Record a pass for the side to move and hand the turn over.
 * The game ends only when the new side also has no legal move —
 * a single pass never ends it.
 * @returns {void}
 */
function passTurn(){
  const st=G.st, who=st.turn, prev=st.turn;
  /* Consecutive passes end the game only after checking the new side too. */
  st.turn=other(prev);
  G.moves.push({text:t('move.pass'),note:'',color:who,pass:true,undo:function(){ st.turn=prev; }});
  G.last=-1;
  G.note='';
  renderAll();
  toast(t('toast.pass',{color:colorName(who)}));
  if(!legalMoves(st).length){
    if(!hasMoveFor(st,other(st.turn))){ endGame(); return; }
  }
  renderStatus();
  maybeAI();
}

/**
 * Advance after a move: pass if the new side has no legal move,
 * end the game if neither side can move, otherwise maybe trigger AI.
 * @returns {void}
 */
function finishTurn(){
  const st=G.st;
  if(!legalMoves(st).length){
    if(!hasMoveFor(st,other(st.turn))){ endGame(); return; }
    passTurn();
    return;
  }
  renderStatus();
  maybeAI();
}

/**
 * Close out the game: determine the winner by disc count,
 * repaint, and show the end-game dialog.
 * @returns {void}
 */
function endGame(){
  G.over=true;
  G.thinking=false;
  G.last=-1;
  const c=counts(G.st);
  const winner = c.white>c.black ? 'white' : (c.black>c.white ? 'black' : null);
  G.winner=winner;
  renderAll();

  const hi=Math.max(c.black,c.white), lo=Math.min(c.black,c.white);
  const kicker = c.empty ? t('end.kickerStuck') : t('end.kickerFull');
  const headline = winner ? (winner===G.player?t('result.youWin'):t('end.aiWin')) : t('result.draw');
  const body = winner
    ? t(c.empty===1?'end.bodyWinOne':'end.bodyWinMany',{color:colorName(winner),hi:hi,lo:lo,empty:c.empty})
    : t('end.bodyDraw',{black:c.black});

  $('#endKicker').textContent=kicker;
  $('#endHeadline').textContent=headline;
  $('#endBody').textContent=body;
  $('#endDialog').hidden=false;
  $('#endClose').focus();
}

/* ------------------------------------------------------------------ *
 * Pointer input
 * ------------------------------------------------------------------ */
/**
 * Convert a pointer event position to a clamped board square index.
 * @param {PointerEvent|MouseEvent} ev
 * @returns {number} square index (y*N+x)
 */
function boardPoint(ev){
  const r=$('#board').getBoundingClientRect();
  let x=Math.floor((ev.clientX-r.left)/r.width*N);
  let y=Math.floor((ev.clientY-r.top)/r.height*N);
  x=Math.max(0,Math.min(N-1,x));
  y=Math.max(0,Math.min(N-1,y));
  return y*N+x;
}

/**
 * Board click handler: gates on game state, then attempts the move.
 * Right-clicks are ignored; taps before start or during AI turns toast instead.
 * @param {PointerEvent|MouseEvent} ev
 * @returns {void}
 */
function boardTap(ev){
  if(ev.button!=null && ev.button>0) return;
  if(!G.started){ return; }
  if(G.over){ toast(t('toast.over')); return; }
  if(G.thinking || G.st.turn!==G.player){
    toast(t('toast.waitAI'));
    return;
  }
  attemptPlace(boardPoint(ev));
}

/* ------------------------------------------------------------------ *
 * AI
 * ------------------------------------------------------------------ */
/**
 * Schedule an AI move ~420ms after the turn passes to the AI.
 * Cancels any pending timer first so double calls don't stack.
 * @returns {void}
 */
function maybeAI(){
  if(!G.started || G.over || G.thinking) return;
  if(G.st.turn===G.player) return;
  clearTimeout(aiTimer);
  aiTimer=setTimeout(function(){ aiMove(); },420);
}

/**
 * Produce and commit the AI's move. Uses the configured model when
 * ready (falling back to the built-in engine on failure), otherwise
 * the engine directly; the chosen move is re-validated against the
 * legal list before being applied. Pads fast replies to ~560ms so
 * the opponent feels deliberate.
 * @returns {Promise<void>}
 */
async function aiMove(){
  if(!G.started || G.over || G.thinking || G.st.turn===G.player) return;
  let legal=legalMoves(G.st);
  if(!legal.length){ passTurn(); return; }

  G.thinking=true;
  G.note='';
  renderAll();

  const started=performance.now();
  let mv=null, note='';

  if(modelReady()){
    try{
      const reply=await requestModelMove(legal);
      if(reply){ mv=reply.mv; note=reply.thought||''; }
      else{
        G.note=t('toast.modelNoLegal');
        toast(t('toast.modelIllegal'));
      }
    }catch(err){
      G.note=t('note.endpointError',{err:describeFetchError(err)});
      toast(t('toast.endpointFail',{err:describeFetchError(err)}));
    }
  }

  if(!mv){
    G.note=G.note||t('toast.engineChoosing');
    renderStatus();
    await sleep(50);
    mv=searchMove(G.st,750);
  }

  /* Pad fast engine replies so the opponent still feels deliberate. */
  const wait=Math.max(0,560-(performance.now()-started));
  if(wait>0) await sleep(wait);

  legal=legalMoves(G.st);
  let chosen=null;
  for(let k=0;k<legal.length;k++){
    if(mv && legal[k].to===mv.to){ chosen=legal[k]; break; }
  }
  G.thinking=false;
  if(!chosen){
    G.note=t('note.rejected');
    renderStatus();
    chosen=searchMove(G.st,500) || legal[0];
    if(!chosen){ G.thinking=false; passTurn(); return; }
  }
  G.thought=note||G.thought;
  G.note='';
  commitMove(chosen);
}

/* ------------------------------------------------------------------ *
 * Asking the model
 * ------------------------------------------------------------------ */
const AI_SYSTEM=[
  'You are a strong Reversi player on an 8x8 board.',
  'Black moves first. A move places a disc on an empty square so that one or more of the opponent\'s discs are trapped in a straight line between the new disc and one of your own discs; every trapped disc flips to your colour. If you have no legal move you must pass.',
  'You will be given the position and the complete list of legal moves as square names (d3, c4 …). Choose exactly one of them and copy it verbatim.',
  'Reply with one JSON object and nothing else: {"move":"<square>","thought":"<12 words at most>"}'
].join('\n');

/**
 * Render the board as ASCII (W/B/.) for the model prompt.
 * @param {{cells:(string|null)[]}} st
 * @returns {string}
 */
function boardText(st){
  const rows=['   +-----------------+'];
  for(let y=0;y<N;y++){
    let line=(N-y)+' | ';
    for(let x=0;x<N;x++){
      const c=st.cells[y*N+x];
      line += (c ? (c==='white'?'W':'B') : '.')+' ';
    }
    rows.push(line+'|');
  }
  rows.push('   +-----------------+');
  rows.push('     a b c d e f g h');
  return rows.join('\n');
}

/**
 * Build the user prompt: side to move, ASCII position, disc counts,
 * recent moves, and the verbatim legal-move list.
 * @param {{to:number,flips:number[]}[]} legal
 * @returns {string}
 */
function aiPrompt(legal){
  const mine=G.st.turn;
  const c=counts(G.st);
  const list=legal.map(function(m){ return squareName(m.to); }).join(' ');
  const recent=G.moves.slice(-8).map(function(m){ return m.text; }).join(' ');
  return [
    'Reversi. You are playing '+(mine==='white'?'White':'Black')+' and it is your turn. Move number '+(Math.floor(G.moves.length/2)+1)+'.',
    '',
    'POSITION — W is White, B is Black, . is empty; rank 8 at the top.',
    boardText(G.st),
    '',
    'DISCS: Black '+c.black+' · White '+c.white+' · empty '+c.empty+'.',
    'RECENT MOVES: '+(recent||'(none)'),
    '',
    'LEGAL MOVES (copy exactly one of these):',
    list,
    '',
    'Corners can never be flipped and edges are steady — avoid handing the opponent a corner, and keep your options open.',
    'Reply with JSON only: {"move":"<square>","thought":"<12 words>"}'
  ].join('\n');
}

/**
 * Extract {move, thought} from a model reply: strips markdown fences,
 * prefers balanced-brace JSON parsing, falls back to a regex square
 * match for non-JSON answers. thought is capped at 180 chars.
 * @param {string} raw - raw model reply text
 * @returns {{move:string,thought:string}}
 */
function parseMoveReply(raw){
  const s=String(raw||'').replace(/```(?:json)?/gi,'');
  let obj=null;
  const start=s.indexOf('{');
  if(start>=0){
    let depth=0, end=-1;
    for(let i=start;i<s.length;i++){
      if(s[i]==='{') depth++;
      else if(s[i]==='}'){ depth--; if(!depth){ end=i; break; } }
    }
    if(end>start){ try{ obj=JSON.parse(s.slice(start,end+1)); }catch(e){ obj=null; } }
  }
  let move=obj && (obj.move||obj.square||obj.bestmove||obj.best_move);
  const thought=obj && (obj.thought||obj.reason||obj.why||'');
  if(!move){
    const m=s.match(/[a-h]\s*[1-8]/i);
    if(m) move=m[0];
  }
  return {move:String(move||''),thought:String(thought||'').slice(0,180)};
}

/**
 * Match a model-proposed square string ('d3', with or without
 * decoration) against the legal move list.
 * @param {string} str
 * @param {{to:number,flips:number[]}[]} legal
 * @returns {{to:number,flips:number[]}|null}
 */
function matchLegal(str,legal){
  const s=String(str||'').toLowerCase().replace(/\s+/g,'');
  const m=s.match(/[a-h][1-8]/);
  if(!m) return null;
  const idx=squareIndex(m[0]);
  const hit=legal.filter(function(mv){ return mv.to===idx; });
  return hit.length ? hit[0] : null;
}

/**
 * Ask the model for a move, up to 3 attempts. Illegal answers are
 * recorded in G.note, appended to the message history, and the model
 * is re-asked. Returns null when every attempt fails.
 * @param {{to:number,flips:number[]}[]} legal
 * @returns {Promise<{mv:{to:number,flips:number[]},thought:string}|null>}
 */
async function requestModelMove(legal){
  const msgs=[
    {role:'system',content:AI_SYSTEM+AI_LANG_NOTE},
    {role:'user',content:aiPrompt(legal)}
  ];
  const example=squareName(legal[0].to);
  for(let attempt=1;attempt<=3;attempt++){
    const raw=await chat(msgs,{temperature:Number(S.cfg.temperature),maxTokens:200});
    const parsed=parseMoveReply(raw);
    const mv=matchLegal(parsed.move,legal);
    if(mv) return {mv:mv,thought:parsed.thought};

    G.note=t('note.attempt',{n:attempt,move:String(parsed.move||'no move').slice(0,18)});
    renderStatus();
    msgs.push({role:'assistant',content:String(raw).slice(0,400)});
    msgs.push({role:'user',content:'That square is not legal in this position and has been reversed. You must reply with one square copied verbatim from the LEGAL MOVES list (for example "'+example+'"). Reply with JSON only.'});
  }
  return null;
}

/* ------------------------------------------------------------------ *
 * New game / undo
 * ------------------------------------------------------------------ */
/**
 * Reset the mutable game state to a fresh initial board
 * (used by both "new game" and "back to start").
 * @returns {void}
 */
function resetBoardState(){
  clearTimeout(aiTimer);
  G.st=initialState();
  G.over=false;
  G.winner=null;
  G.last=-1;
  G.moves=[];
  G.thinking=false;
  G.note='';
  G.thought='';
  $('#endDialog').hidden=true;
}

/**
 * Return to the colour-selection screen: fresh board, start overlay shown.
 * @returns {void}
 */
function resetToStart(){
  resetBoardState();
  G.started=false;
  G.player='black';
  drawSquares();
  $('#startOverlay').hidden=false;
  renderAll();
}

/**
 * Begin a game with the player as `side` ('black'|'white');
 * the AI plays the other colour and opens if needed.
 * @param {string} side
 * @returns {void}
 */
function startGame(side){
  resetBoardState();
  G.player=side;
  G.started=true;
  drawSquares();
  $('#startOverlay').hidden=true;
  renderAll();
  toast(side==='black' ? t('toast.youAreFirst',{color:colorName(side)}) : t('toast.youAreSecond',{color:colorName(side)}));
  if(G.st.turn!==G.player) maybeAI();
}

/**
 * Take back moves via their stored undo closures. With undoAi off,
 * rewinds a whole round (player + AI); with it on, steps back one
 * ply at a time and lets the AI re-think if the turn returns to it.
 * @returns {void}
 */
function undo(){
  if(!G.started || G.thinking || !G.moves.length) return;
  clearTimeout(aiTimer);
  let count=0;
  if(S.cfg.undoAi){
    G.moves.pop().undo();
    count=1;
  }else{
    do{
      G.moves.pop().undo();
      count++;
    } while(G.moves.length && G.st.turn!==G.player);
  }
  const lastMove=G.moves[G.moves.length-1];
  G.last=lastMove && !lastMove.pass ? squareIndex(lastMove.text) : -1;
  G.over=false;
  G.winner=null;
  G.note='';
  G.thought='';
  $('#endDialog').hidden=true;
  renderAll();
  toast(count>1 ? t('toast.roundBack') : (G.st.turn===G.player ? t('toast.moveBack') : t('toast.aiBack')));
  if(G.st.turn!==G.player) maybeAI();
}

/* ------------------------------------------------------------------ *
 * Toast & settings
 * ------------------------------------------------------------------ */
let toastTimer=null;
/**
 * Show a transient toast message; each call replaces and resets the timer.
 * @param {string} msg - text (plain textContent, not HTML)
 * @param {number} [ms=2800] - visible duration
 * @returns {void}
 */
function toast(msg,ms){
  const el=$('#toast');
  el.textContent=msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer=setTimeout(function(){ el.classList.remove('show'); },ms||2800);
}

/**
 * Update the status pill, AI badge/line, and settings-button visibility
 * to reflect whether a model endpoint is configured.
 * @returns {void}
 */
function syncAiLabels(){
  const ready=modelReady();
  const name=ready ? String(S.cfg.model||'AI') : t('status.local');
  $('#statusText').textContent=name;
  $('#statusPill').classList.toggle('on',ready);
  $('#statusPill').hidden=!ready;
  $('#settingsBtn').hidden=!ready;
  $('#connectBtn').hidden=ready;
  $('#aiBadge').textContent=ready?t('ai.badgeModel'):t('ai.badgeLocal');
  $('#aiLine').textContent=ready
    ? t('ai.lineModel',{name:name})
    : t('ai.lineLocal');
}

/** Populate the settings sheet from S.cfg and show it. @returns {void} */
function openSettings(){
  $('#cfgUrl').value=S.cfg.baseUrl||'';
  $('#cfgKey').value=S.cfg.apiKey||'';
  $('#cfgModel').value=S.cfg.model||'';
  $('#cfgTemp').value=String(S.cfg.temperature);
  $('#cfgTempVal').textContent=Number(S.cfg.temperature).toFixed(2);
  $('#cfgResolved').textContent=resolveEndpoint(S.cfg.baseUrl)||'—';
  $('#cfgUndoAi').checked=!!S.cfg.undoAi;
  $('#testResult').textContent='';
  $('#testResult').className='testResult';
  $('#modelChips').hidden=true;
  $('#modelChips').innerHTML='';
  $('#cfgKey').type='password';
  $('#toggleKey').textContent=t('settings.show');
  $('#settingsSheet').hidden=false;
}
/** Hide the settings sheet. @returns {void} */
function closeSettings(){ $('#settingsSheet').hidden=true; }

/**
 * Read the settings form into S.cfg, persist it, refresh labels,
 * close the sheet, and toast whether the model or local engine will play.
 * @returns {void}
 */
function saveSettings(){
  S.cfg={
    baseUrl:$('#cfgUrl').value.trim()||DEFAULT_CFG.baseUrl,
    apiKey:$('#cfgKey').value,
    model:$('#cfgModel').value.trim()||DEFAULT_CFG.model,
    temperature:Number($('#cfgTemp').value),
    undoAi:$('#cfgUndoAi').checked
  };
  saveCfg();
  syncAiLabels();
  closeSettings();
  toast(modelReady() ? t('toast.savedAI',{model:S.cfg.model}) : t('toast.savedLocal'));
}

/**
 * Ping the configured endpoint with a trivial prompt and show the
 * result in the settings sheet. Temporarily swaps S.cfg with the
 * form's values so unsaved edits are tested.
 * @returns {Promise<void>}
 */
async function testConnection(){
  const btn=$('#testConn'), out=$('#testResult');
  const cfg={baseUrl:$('#cfgUrl').value.trim(),apiKey:$('#cfgKey').value,model:$('#cfgModel').value.trim(),temperature:0.2};
  if(!cfg.baseUrl || !cfg.model){
    out.textContent=t('settings.testNeedBoth');
    out.className='testResult bad';
    return;
  }
  const prev=Object.assign({},S.cfg);
  S.cfg=cfg;
  btn.disabled=true;
  out.textContent=t('settings.testing');
  out.className='testResult';
  try{
    await chat([{role:'user',content:'Reply with the single word: ready'}],{maxTokens:12,temperature:0});
    out.textContent=t('settings.connected');
    out.className='testResult ok';
  }catch(err){
    out.textContent=describeFetchError(err);
    out.className='testResult bad';
  }finally{
    S.cfg=prev;
    btn.disabled=false;
  }
}

/**
 * Fetch the endpoint's model list and render clickable chips that
 * fill the model field. Capped at 60 models.
 * @returns {Promise<void>}
 */
async function fetchModels(){
  const btn=$('#fetchModels'), box=$('#modelChips');
  btn.disabled=true;
  try{
    const res=await fetch(modelsEndpoint(),{headers:authHeaders(S.cfg)});
    if(!res.ok) throw new Error(t('err.requestFailed',{status:res.status}));
    const data=await res.json();
    const ids=(data && data.data ? data.data : []).map(function(m){ return m && m.id; }).filter(Boolean).slice(0,60);
    if(!ids.length){ toast(t('toast.noModels')); return; }
    box.innerHTML=ids.map(function(id){ return '<button type="button" data-model="'+esc(id)+'">'+esc(id)+'</button>'; }).join('');
    box.hidden=false;
    $$('#modelChips button').forEach(function(b){ b.onclick=function(){ $('#cfgModel').value=b.dataset.model; }; });
  }catch(err){
    toast(describeFetchError(err));
  }finally{
    btn.disabled=false;
  }
}

/* ------------------------------------------------------------------ *
 * Wiring & boot
 * ------------------------------------------------------------------ */
/**
 * Bind all UI event handlers (settings sheet, board taps, dialogs,
 * language selector, share, contact form).
 * @returns {void}
 */
function wire(){
  $('#settingsBtn').onclick=openSettings;
  $('#connectBtn').onclick=openSettings;
  $('#statusPill').onclick=openSettings;
  $('#aiSettingsBtn').onclick=openSettings;
  $('#newBtn').onclick=resetToStart;
  $('#undoBtn').onclick=undo;
  $('#board').addEventListener('click',boardTap);
  $$('[data-close-settings]').forEach(function(b){ b.onclick=closeSettings; });
  $('#settingsForm').addEventListener('submit',function(ev){ ev.preventDefault(); saveSettings(); });
  $('#toggleKey').onclick=function(){
    const k=$('#cfgKey');
    k.type = k.type==='password' ? 'text' : 'password';
    $('#toggleKey').textContent = k.type==='password' ? t('settings.show') : t('settings.hide');
  };
  $('#cfgTemp').oninput=function(){ $('#cfgTempVal').textContent=Number($('#cfgTemp').value).toFixed(2); };
  $('#cfgUrl').oninput=function(){ $('#cfgResolved').textContent=resolveEndpoint($('#cfgUrl').value)||'—'; };
  $('#testConn').onclick=testConnection;
  $('#fetchModels').onclick=fetchModels;
  $$('.startBtns [data-first]').forEach(function(b){
    b.onclick=function(){ startGame(b.dataset.first); };
  });
  $('#endClose').onclick=function(){ $('#endDialog').hidden=true; };
  $('#endNew').onclick=function(){ $('#endDialog').hidden=true; resetToStart(); };
  $$('[data-close-end]').forEach(function(b){ b.onclick=function(){ $('#endDialog').hidden=true; }; });
  document.addEventListener('keydown',function(ev){
    if(ev.key!=='Escape') return;
    if(!$('#settingsSheet').hidden){ closeSettings(); return; }
    if(!$('#endDialog').hidden){ $('#endDialog').hidden=true; }
  });
}

loadCfg();
drawSquares();
syncAiLabels();
wire();
resetToStart();


  /* ---------- Language selector ---------- */
  // Each language is a separate HTML file; picking one navigates to it.
  const langSelect = document.getElementById('langSelect');
  if (langSelect) {
    const langBtn = langSelect.querySelector('.lang-btn');
    const langMenu = langSelect.querySelector('.lang-menu');
    const langItems = [...langMenu.querySelectorAll('li')];
    const langFull = langBtn.querySelector('.lang-full');
    const langCode = langBtn.querySelector('.lang-code');
    const curFile = location.pathname.split('/').pop() || 'index.html';
    /** Mark the menu item matching the current page as selected. @returns {void} */
    const markLang = () => {
      langItems.forEach(li => {
        const on = li.dataset.value === curFile;
        li.setAttribute('aria-selected', on ? 'true' : 'false');
        if (on) { langFull.textContent = li.dataset.full; langCode.textContent = li.dataset.code; }
      });
    };
    /** Close the language dropdown menu. @returns {void} */
    const closeLang = () => { langMenu.hidden = true; langBtn.setAttribute('aria-expanded', 'false'); };
    markLang();
    langBtn.addEventListener('click', e => {
      e.stopPropagation();
      const open = langMenu.hidden;
      langMenu.hidden = !open;
      langBtn.setAttribute('aria-expanded', String(open));
    });
    langItems.forEach(li => li.addEventListener('click', () => { location.href = li.dataset.value; }));
    document.addEventListener('click', e => { if (!langSelect.contains(e.target)) closeLang(); });
    document.addEventListener('keydown', e => { if (e.key === 'Escape') closeLang(); });
  }

  /* ---------- Share ---------- */
  /**
   * Share the page via the Web Share API, falling back to copying
   * the URL to the clipboard (with a toast) on older browsers.
   * @returns {Promise<void>}
   */
  async function sharePage(){
    const data = { title: document.title, url: location.href };
    try {
      if (navigator.share) { await navigator.share(data); }
      else {
        await navigator.clipboard.writeText(location.href);
        toast(t('nav.copied'));
      }
    } catch (e) {}
  }
  const shareBtn = document.getElementById('shareBtn');
  if (shareBtn) shareBtn.addEventListener('click', sharePage);
  const footShare = document.getElementById('footShare');
  if (footShare) footShare.addEventListener('click', sharePage);

  /* ---------- Contact dialog ---------- */
  const contactSheet = document.getElementById('contactSheet');
  const contactForm = document.getElementById('contactForm');
  const contactStatus = document.getElementById('contactStatus');
  const cfSend = document.getElementById('cfSend');
  /** Hide the contact dialog. @returns {void} */
  function closeContact(){ if (contactSheet) contactSheet.hidden = true; }
  $$('[data-contact-open]').forEach(function(btn){
    btn.addEventListener('click', function(){
      if (!contactSheet) return;
      contactStatus.hidden = true; contactStatus.textContent = '';
      contactStatus.className = 'cStatus';
      contactSheet.hidden = false;
      const n = document.getElementById('cfName'); if (n) n.focus();
    });
  });
  $$('[data-close-contact]').forEach(function(el){ el.addEventListener('click', closeContact); });
  document.addEventListener('keydown', function(ev){
    if (ev.key === 'Escape' && contactSheet && !contactSheet.hidden) closeContact();
  });
  if (contactForm) contactForm.addEventListener('submit', async function(ev){
    ev.preventDefault();
    if (cfSend.disabled) return;
    /**
     * Show a status line inside the contact sheet.
     * @param {string} msg
     * @param {boolean} ok - success styling
     */
    function status(msg, ok){
      contactStatus.hidden = false;
      contactStatus.textContent = msg;
      contactStatus.className = 'cStatus ' + (ok ? 'ok' : 'err');
    }
    const name = document.getElementById('cfName').value.trim();
    const email = document.getElementById('cfEmail').value.trim();
    const message = document.getElementById('cfMessage').value.trim();
    if (!name) { status(t('contact.errName'), false); return; }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { status(t('contact.errEmail'), false); return; }
    if (message.length < 10) { status(t('contact.errMessage'), false); return; }
    cfSend.disabled = true;
    const sendLabel = cfSend.querySelector('span');
    const oldLabel = sendLabel ? sendLabel.textContent : '';
    if (sendLabel) sendLabel.textContent = t('contact.sending');
    try {
      const body = new URLSearchParams({
        name: name, email: email, message: message,
        website: contactForm.querySelector('[name="website"]').value || ''
      });
      const res = await fetch('https://jctansg.alwaysdata.net/contact/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: body
      });
      const data = await res.json().catch(function(){ return {}; });
      if (res.ok && data.ok) {
        contactForm.reset();
        status(t('contact.success'), true);
        setTimeout(closeContact, 2200);
      } else {
        status(t('contact.error'), false);
      }
    } catch (e) {
      status(t('contact.error'), false);
    } finally {
      cfSend.disabled = false;
      if (sendLabel) sendLabel.textContent = oldLabel;
    }
  });
})();
