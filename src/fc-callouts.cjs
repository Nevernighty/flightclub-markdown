"use strict";
// FlightClub Markdown. Local, explicit, one-editor changes only.
const nativeTypes = [
  ["note","Нотатка"],["info","Довідка"],["tip","Порада"],["todo","Наступний крок"],
  ["question","Питання"],["warning","Увага"],["danger","Небезпека"],["bug","Помилка"],
  ["success","Результат"],["example","Приклад"],["quote","Цитата"],["abstract","Підсумок"],
  ["failure","Невдала спроба"]
];
const kinds = [
  ["warning","Огляд лідара",/перекриває сектор|огляд недоступний|сліпа зона лідара|перекрито огляд лідара/iu],
  ["warning","Ризик втрати даних",/конфлікт|видален|перезапис|зника|втрат[аи]|data loss|delet|overwrite|conflict/iu],
  ["danger","Застереження",/небезпек|коротке замикання|займан|не вмикати|hazard|do not power/iu],
  ["bug","Що пішло не так",/дефект|перекіс|збій|не працює|помилк|відшарува|fail(ed|ure)|bug\b|error\b/iu],
  ["question","Що слід уточнити",/\?|чи можна|уточни|невідом|питання/iu],
  ["todo","Наступний крок",/виконати|перевірити|потрібно|нагадати|дедлайн|\btodo\b|to.do\b/iu],
  ["abstract","Ухвалене рішення",/затвердили|вирішили|ухвалили|agreed|decision/iu],
  ["success","Результат перевірки",/тест пройдено|успішно|перевірено|тести пройшли|tests? passed/iu],
  ["example","Приклад",/приклад|наприклад|example/iu],
  ["info","Комплектування та ціна",/кошторис|ціна|вартість|специфікац|комплектув|\bbom\b/iu],
  ["tip","Налаштування друку",/філамент|шар[уи]|швидкість друку|сопло|petg|infill|bambu/iu],
  ["note","Примітка до процедури",/\bsop\b|інструкц|процедур/iu],
  ["abstract","Підсумок зустрічі",/зустріч|протокол|нарада|minutes|meeting/iu],
  ["example","Практична вправа",/education|навчан|курсант|заняття|вправа/iu],
  ["note","Примітка до монтажу",/media|монтаж|сценарі|відео|субтитр/iu],
  ["info","Умови випробування",/r&d|дослід|експеримент|випробуван/iu]
];
const same = (a,b) => a.line === b.line && a.ch === b.ch;
const clean = s => String(s).replace(/^\uFEFF/,"").replace(/\r\n?/g,"\n");
const safeId = s => typeof s === "string" && /^[\p{L}\p{N}][\p{L}\p{N}_ -]{0,79}$/u.test(s);
function catalog(app) {
  const types = new Map(nativeTypes.map(([id,title])=>[id,{id,title}]));
  try {
    const api = app.plugins?.plugins?.["callout-studio"]?.api;
    if (api?.version >= 2 && typeof api.getCallouts === "function") {
      for (const c of api.getCallouts()) {
        if (!safeId(c.id) || types.has(c.id.toLowerCase())) continue;
        const id = c.id.toLowerCase().trim().replace(/ +/g,"-");
        if (!types.has(id)) types.set(id,{id,title:String(c.title||id).replace(/[\r\n]/g," ").slice(0,110)});
      }
      return {types,studio:true};
    }
  } catch { /* Older or unavailable Studio must not break editing. */ }
  return {types:new Map(nativeTypes.map(([id,title])=>[id,{id,title}])),studio:false};
}
function suggest(text,path) {
  for (const sample of [text.slice(0,5000),path]) {
    const item = kinds.find(([, , test])=>test.test(sample));
    if (item) return {id:item[0],title:item[1]};
  }
  return {id:"note",title:"Нотатка"};
}
function guardSection(lines,start,end) {
  let yaml = /^\uFEFF?---\s*$/.test(lines[0]), fence = "", math = false, comment = false;
  for (let i=0;i<=end;i++) {
    const raw=lines[i], line=raw.replace(/^(?: {0,3}>[ \t]?)+/,"");
    if (yaml) {
      if (i>=start) throw Error("Властивості YAML залишаються окремо. Виберіть основний текст.");
      if (i && /^(?:---|\.\.\.)\s*$/.test(raw)) yaml=false;
      continue;
    }
    const m=/^[ \t]*(`{3,}|~{3,})/.exec(line);
    if (fence || m) {
      if (i>=start) throw Error("Виберіть звичайний текст поза блоком коду.");
      if (!fence) fence=m[1];
      else if (m && m[1][0]===fence[0] && m[1].length>=fence.length && !line.slice(m[0].length).trim()) fence="";
      continue;
    }
    const protectedLine=math||comment||/^\s*\$\$|%%|<!--/.test(line);
    if (/^\s*\$\$\s*$/.test(line)) math=!math;
    if ((line.match(/%%/g)||[]).length % 2) comment=!comment;
    if (line.includes("<!--")) comment=true;
    if (line.includes("-->")) comment=false;
    if (i>=start && (protectedLine || /^(?: {4}|\t| {0,3}>|\s*[-*+] \[[^\]]\]\s)/.test(raw)))
      throw Error("Виберіть звичайний абзац. Задачі, цитати, формули й коментарі лишаються на місці.");
  }
}
function capture(editor,view) {
  if (!view?.file || !/\.md$/i.test(view.file.path) || editor.listSelections?.().length>1)
    throw Error("Потрібна одна ділянка у відкритій Markdown-нотатці.");
  const from=editor.getCursor("from"), to=editor.getCursor("to");
  const text=editor.getValue(), lines=text.split("\n"), start=from.line;
  const end=to.line>start && to.ch===0 ? to.line-1 : to.line;
  const body=lines.slice(start,end+1).join("\n");
  return {editor,view,file:view.file,path:view.file.path,mtime:view.file.stat?.mtime,text,from,to,lines,start,end,body};
}
function plan(s, mode,id,title,fold="") {
  if (!safeId(id)||!["","+","-"].includes(fold)||/[\r\n]/.test(title)||title.length>140)
    throw Error("Перевірте тип, назву та режим згортання.");
  const {from,to,lines,start,end,body}=s;
  guardSection(lines,start,end);
  const line=lines[start], marker="[!"+id+"]";
  if (mode==="inline") {
    const part=line.slice(from.ch,to.ch);
    if (from.line!==to.line||!part.trim()||part.length>300||/[`\[\]{}|*\\<>$~_]/.test(line))
      throw Error("Виділіть до 300 символів у звичайному рядку без посилань чи розмітки.");
    const left=part.length-part.trimStart().length, right=part.length-part.trimEnd().length;
    return {from:{line:start,ch:from.ch+left},to:{line:start,ch:to.ch-right},text:marker+"{"+part.trim()+"}"};
  }
  if (mode==="heading") {
    const m=/^(#{1,6}[ \t]+)(?![ \t]|\[!)(\S.*)$/.exec(line);
    if (start!==end || !m) throw Error("Поставте курсор у звичайний заголовок із #.");
    const p={line:start,ch:m[1].length};
    return {from:p,to:p,text:marker+" "};
  }
  if (mode!=="block") throw Error("Невідомий формат.");
  if (!same(from,to) && (from.ch || (to.ch!==0 && to.ch!==lines[end].length)))
    throw Error("Для блоку виділіть цілі рядки або виберіть «У рядку».");
  const group=lines.slice(start,end+1);
  if (group.some(l=>/^ {0,3}(?:#{1,6}\s|(?:[-+*]|\d+[.)])\s|(?:---+|===+)\s*$)|\|.*\||\s\^[\w-]+\s*$/.test(l.replace(/\[\[[^\]]+\]\]/g,""))))
    throw Error("Виберіть абзац поза заголовком, списком, таблицею чи блоком з ідентифікатором.");
  const prefix=start && lines[start-1].trim() ? "\n" : "";
  const suffix=lines[end+1]?.trim() ? "\n" : "";
  return {from:{line:start,ch:0},to:{line:end,ch:lines[end].length},
    text:prefix+"> "+marker+fold+(title.trim()?" "+title.trim():"")+"\n"+body.split("\n").map(l=>"> "+l).join("\n")+suffix};
}
function unchanged(plugin,s) {
  const {file,view,editor,path,from,to}=s, {workspace,vault}=plugin.app;
  const meta=plugin.driveFiles?.get?.(path);
  if (view.file!==file || file.path!==path || view.editor!==editor || workspace.getActiveFile()!==file ||
      vault.getAbstractFileByPath(path)!==file || workspace.activeEditor?.editor && workspace.activeEditor.editor!==editor ||
      file.stat?.mtime!==s.mtime || editor.getValue()!==s.text || editor.listSelections?.().length>1 ||
      !same(from,editor.getCursor("from")) || !same(to,editor.getCursor("to")))
    throw Error("Нотатка або виділення змінилися. Відкрийте команду знову.");
  if (view.getMode?.()==="preview" || editor.cm?.state?.readOnly || meta?.canEdit===false ||
      (meta?.fileId && plugin._canWriteDriveVault?.()===false) ||
      (plugin.linkFor?.(file)?.slug && plugin.vaultConfig?.pairedCanEdit===false))
    throw Error("Ця нотатка доступна лише для читання.");
  const session=plugin.liveSession?.file===file ? plugin.liveSession : null;
  if (plugin.treeSyncBusy || plugin.driveDownloading || plugin.publishingDrive || plugin.updatingPlugin ||
      session?.busy || session?.conflict || session?.batch || session?.applyingRemote)
    throw Error("Завершіть синхронізацію або узгодьте конфлікт і спробуйте ще раз.");
}
async function commit(plugin,s,patch,active=()=>true) {
  if (!active()) return false;
  unchanged(plugin,s);
  const {vault}=plugin.app, io=plugin.safeVaultIo, a=vault.adapter;
  if (!a?.writeBinary||!a?.readBinary||!a?.append||!io?.recordPreImage)
    throw Error("Немає доступу до локальної історії. Редагування призупинено.");
  const disk=await vault.read(s.file);
  if (clean(disk)!==clean(s.text)) throw Error("Зачекайте, доки Obsidian збереже останню зміну, та повторіть.");
  if (!active()) return false;
  unchanged(plugin,s);
  const record=await io.recordPreImage(s.file,{op:"callout",reason:"Перш ніж оформити текст",fileId:plugin.driveFiles?.get?.(s.path)?.fileId||null});
  if (!record?.walFile) throw Error("Копію не створено. Змін у нотатці немає.");
  const bytes=await io.readSnapshotBytes(record.walFile);
  const snapshots=await io.listSnapshots({pathFilter:s.path,limit:8});
  if (!bytes || new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes)!==disk ||
      !snapshots.some(row=>row.walFile===record.walFile && row.path===s.path))
    throw Error("Копія в історії не пройшла перевірку. Нотатка без змін.");
  if (disk!==await vault.read(s.file)) throw Error("На диску з’явилася нова версія. Оновіть нотатку.");
  if (!active()) return false;
  unchanged(plugin,s);
  s.editor.replaceRange(patch.text,patch.from,patch.to,"fc-callout");
  return true;
}
function register(plugin,{Modal,Notice}) {
  const panels=new Set();
  plugin.register(()=>{for(const panel of panels) panel.close();panels.clear();});
  const show=(editor,view)=>{
    let s;
    try {s=capture(editor,view);unchanged(plugin,s);} catch(e){new Notice(e.message);return;}
    const {studio,types}=catalog(plugin.app),pick=suggest(s.body,s.path);
    const modal=new Modal(plugin.app), root=modal.contentEl;
    let busy=false,open=true;
    modal.onClose=()=>{open=false;panels.delete(modal);root.empty();};
    modal.titleEl.setText("Оформити фрагмент");
    root.addClass("fc-callouts");
    root.createEl("p",{cls:"fc-callouts-meta",text:studio?"Callout Studio · Стилі з вашого сховища":"Блоки Obsidian · Увімкніть Callout Studio для заголовків і фраз"});
    const field=(name,tag)=>{const row=root.createEl("label");row.createEl("span",{text:name});return row.createEl(tag);};
    const options=(node,list)=>list.forEach(([value,text])=>node.createEl("option",{text,attr:{value}}));
    const type=field("Тип","select");
    options(type,Array.from(types.values(),c=>[c.id,c.title+"  ·  "+c.id]));
    type.value=pick.id;
    const mode=field("Формат","select");
    options(mode,[["block","Блок"],...(studio?[["heading","Заголовок"],["inline","У рядку"]]:[])]);
    if (studio && s.from.line===s.to.line && !same(s.from,s.to) && (s.from.ch || s.to.ch!==s.lines[s.start].length)) mode.value="inline";
    else if (studio && /^#{1,6}\s/.test(s.body)) mode.value="heading";
    const title=field("Назва","input");title.value=pick.title;title.maxLength=140;
    const fold=field("Показ","select"); options(fold,[["","Без згортання"],["+","Відкритий"],["-","Згорнутий"]]);
    if (pick.id==="warning") fold.value="+";
    const prev=root.createEl("pre",{cls:"fc-callouts-preview"});
    const status=root.createEl("p",{cls:"fc-callouts-meta",attr:{role:"status"}});
    const bar=root.createDiv({cls:"fc-callouts-actions"});
    const recent=bar.createEl("button",{text:"Історія цієї нотатки"});
    recent.onclick=()=>{modal.close();void plugin.openTimeMachineModal(s.path);};
    const add=bar.createEl("button",{cls:"mod-cta",text:"Застосувати"});
    function preview(){
      title.parentElement.hidden=fold.parentElement.hidden=mode.value!=="block";
      add.disabled=true;
      try {
        const p=plan(s,mode.value,type.value,title.value,fold.value);
        const local=s.lines.slice(s.start,s.end+1);
        const sample=local[0].slice(0,p.from.ch)+p.text+local[local.length-1].slice(p.to.ch);
        prev.textContent=sample.slice(0,1200)+(sample.length>1200?"…":"");
        status.textContent="Спочатку збережемо копію в Машині часу. Скасувати зміну можна в редакторі.";
        add.disabled=busy;
      } catch(e) {prev.textContent="";status.textContent=e.message;}
    }
    type.onchange=()=>{title.value=type.value===pick.id?pick.title:types.get(type.value).title;preview();};
    mode.onchange=fold.onchange=title.oninput=preview;
    add.onclick=async()=>{
      if (busy) return;
      busy=true;
      for (const e of [add,recent,title,mode,fold,type]) e.disabled=true;
      try {
        const current=catalog(plugin.app);
        if (!current.types.has(type.value)||(!current.studio && mode.value!=="block")) throw Error("Стиль став недоступним. Відкрийте меню знову.");
        const patch=plan(s,mode.value,type.value,title.value,fold.value);
        status.textContent="Перевіряємо локальну копію…";
        if (await commit(plugin,s,patch,()=>open)) {modal.close();editor.focus();}
      } catch(e) {
        status.textContent=e?.message||"Перевірка не вдалася. Відкрийте нотатку знову.";
        busy=false;
        for (const e of [add,recent,title,mode,fold,type]) e.disabled=false;
      }
    };
    preview(); panels.add(modal); modal.open();
  };
  plugin.addCommand({id:"context-callout",name:"Оформити фрагмент · Callout Studio",editorCallback:show});
  plugin.addCommand({id:"callout-recovery",name:"Історія цієї нотатки · Машина часу",editorCallback:(_,v)=>void plugin.openTimeMachineModal(v.file?.path||"")});
  plugin.registerEvent(plugin.app.workspace.on("editor-menu",(menu,editor,view)=>{
    if (view?.file?.extension==="md") menu.addItem(i=>i.setTitle("Оформити фрагмент · FlightClub").setIcon("text-quote").onClick(()=>show(editor,view)));
  }));
}
module.exports={register,suggest,catalog,capture,plan,commit};
