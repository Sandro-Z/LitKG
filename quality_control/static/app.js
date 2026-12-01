'use strict';
const $=s=>document.querySelector(s);
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const labels={specialization:'领域专门化',granularity:'粒度',completeness:'完整性',correctness:'正确性',ontology:'本体合规',coverage:'覆盖代理'};
const colors=['#178581','#d49637','#6871b4','#c36d71','#409cc0','#7d9a4e'];
const verdicts={SUPPORTED:'支持',PARTIALLY_SUPPORTED:'部分支持',CONTRADICTED:'原文反证',UNSUPPORTED:'原文不支持',INSUFFICIENT_EVIDENCE:'证据不足',SOURCE_CONFLICT:'来源冲突'};
let graphs=[],selected=new Set(),config={},activeClaim=null,activeTab='compare',poll=null,roundByGraph={},humanState=null;
const deletingGraphs = new Set();
let refreshVersion = 0;
const importErrors = {
  GRAPH_DELETE_CONFIRMATION_REQUIRED: "删除前需确认目标图谱。",
  LLM_REPEATED_HTTP_400: "模型服务连续返回 HTTP 400，评审已中止",
  LLM_TIMEOUT: "等待模型响应超时",
  LLM_REPEATED_TIMEOUT: "连续三次模型请求超时，评审已停止",
  LLM_TRANSPORT_ERROR: "无法连接模型服务",
  LLM_REPEATED_TRANSPORT_ERROR: "模型连接连续失败，评审已停止",
  RUN_TIME_LIMIT: "已达到评审时间上限，已保留部分结果",
  RUN_CANCELLED: "评审已停止，已保留部分结果",
  RUN_NOT_ACTIVE: "此评审已结束",
  RUN_TIME_LIMIT_INVALID: "评审时间上限配置无效",
  GRAPH_DELETE_BUSY: "质控数据库正忙，请稍后重试",
  GRAPH_DELETE_CONFLICT: "图谱存在未解除的关联，删除已回滚",
  GRAPH_DELETE_DISK_FULL: "删除图谱时 SQLite 可用空间不足（SQLITE_FULL），操作已回滚",
  GRAPH_DELETE_DATABASE_READ_ONLY: "质控数据库无写入权限，删除未完成",
  GRAPH_DELETE_STORAGE_ERROR: "图谱删除未完成，数据库写入失败",
  GRAPH_REVIEW_ACTIVE: "此图谱有排队或运行中的评审，完成后再删除。",
  LITKG_EXPORT_TOO_LARGE: 'LitKG 快照超过读取上限（图谱导出为 128 MiB）。请缩小知识库范围。',
  LITKG_UPSTREAM_HTTP_404: 'LitKG API 未找到该知识库或导出接口，请重新加载列表并确认 API 已更新。',
  LITKG_UPSTREAM_TIMEOUT: 'LitKG 导出等待超时，请检查主 API 的导出耗时。',
  LITKG_UPSTREAM_UNREACHABLE: '质控服务连不上 LitKG API，请检查 QC_LITKG_URL。',
  LITKG_UPSTREAM_INVALID_JSON: 'LitKG API 返回的内容无法解析为 JSON。',
  SOURCE_UPLOAD_INVALID: '原文上传数据无效。',
  SOURCE_UPLOAD_TOO_LARGE: '同次上传的原文件合计不得超过 32 MiB。',
  SOURCE_DOCUMENT_ID_UNMATCHED: '文献文件名无法与图谱的文档 ID 对应，请填写文献 ID 映射。',
  SOURCE_DOCUMENT_ID_INVALID: '文献 ID 必须是非空字符串。',
  SOURCE_DOCUMENT_ID_DUPLICATE: '同一个文档 ID 对应了多份上传文件。',
  SOURCE_INVALID_PDF: '选中的文件没有有效的 PDF 文件头。',
  SOURCE_UNREADABLE: '无法解析原文件，PDF 可能损坏或已加密。',
  SOURCE_NO_TEXT: '原文没有可提取的文本。扫描版 PDF 请先 OCR，再上传文本。',
  SOURCE_TEXT_TOO_LARGE: '单份文献的提取文本超过 200 万字符。',
  SOURCE_INVALID_UTF8: 'TXT 或 Markdown 原文必须使用 UTF-8 编码。',
  SOURCE_FILE_TYPE: '原文文件须为 PDF、TXT 或 Markdown。'
};
function importError(code) {
  if (typeof code === 'string' && /^LITKG_UPSTREAM_HTTP_[1-5]\d{2}$/.test(code)) {
    return importErrors[code] || ('LitKG 导出接口返回 HTTP ' + code.slice(-3) + '。');
  }
  return importErrors[code] || code;
}

async function api(path,data){const r=await fetch(path,data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});const v=await r.json();if(!r.ok)throw Error(importError(v.error)||'请求失败');return v;}
function notice(text,error=false){$('#notice').textContent=text;$('#notice').classList.toggle('error',error);}
async function guarded(fn){try{await fn();}catch(e){notice(e.message,true);}}
function on(id,fn){$(id).addEventListener('click',()=>guarded(fn));}
function score(v){return v===null||v===undefined?'—':Number(v).toFixed(1);}
function badge(text,kind=''){return `<span class="badge ${kind}">${esc(text)}</span>`;}
function switchTab(tab){activeTab=tab;document.querySelectorAll('.tab').forEach(x=>x.classList.toggle('hidden',x.id!==tab));document.querySelectorAll('[data-tab]').forEach(x=>x.classList.toggle('active',x.dataset.tab===tab));if(tab==='audit')guarded(renderAudit);if(tab==='human')guarded(renderSample);if(tab==='import')guarded(renderGoldSources);}
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>switchTab(b.dataset.tab));
function currentGraph(selector){return graphs.find(g=>g.id===$(selector).value);}
function displayClaim(c){const value=x=>x?.label??x?.value??x?.text??x?.id??'?';return `${value(c.subject)} — ${c.predicate} → ${value(c.object)}`;}
let graphOverviewSignature = '', graphOptionsMarkup = null;
let auditPage = {graph: null, offset: 0}, auditViewKey = '';
let auditLoadVersion = 0, sampleLoadVersion = 0, claimLoadVersion = 0;
async function refresh() { const version = ++refreshVersion;const result = await api('/api/graphs?view=overview'); if (version !== refreshVersion) return; const oldAudit=$('#audit-graph').value,oldHuman=$('#human-graph').value; const signature = JSON.stringify(result.graphs);
  const graphListChanged = signature !== graphOverviewSignature;
  graphOverviewSignature = signature;
  graphs = result.graphs;selected=new Set([...selected].filter(id=>graphs.some(g=>g.id===id)));if(!selected.size)graphs.slice(0,3).forEach(g=>selected.add(g.id));const options=graphs.map(g=>`<option value="${esc(g.id)}">${esc(g.name)} · ${g.claim_count} claims</option>`).join('');if (graphOptionsMarkup !== options) { document.querySelectorAll('.graph-select').forEach(s=>s.innerHTML=options); graphOptionsMarkup = options; }if(graphs.some(g=>g.id===oldAudit))$('#audit-graph').value=oldAudit;if(graphs.some(g=>g.id===oldHuman))$('#human-graph').value=oldHuman;if (graphListChanged) renderCompare();if(activeTab==='audit')await renderAudit();if(activeTab==='human')await renderSample();if(poll)clearTimeout(poll);if(graphs.some(g=>['queued','running'].includes(g.latest_run?.status)))poll=setTimeout(()=>guarded(refresh),5000);}
async function deleteGraph(id, button) {
  const graph = graphs.find(item => item.id === id);
  if (!graph || deletingGraphs.has(id)) return;
  if (!window.confirm("永久删除质控图谱「" + graph.name + "」及其全部评审结果？此操作无法撤销。")) return;
  deletingGraphs.add(id);
  button.disabled = true;
  try {
    await api('/api/graphs/' + encodeURIComponent(id) + '/delete', { confirm_graph_id: id });
    if (currentGraph('#human-graph')?.id === id) {
      $('#review-round').innerHTML = '';
      humanState = null;
      $('#sample-info').textContent='尚未创建评审轮次。';$('#sample-list').innerHTML='';$('#claim-detail').innerHTML='';activeClaim=null;
    }
    delete roundByGraph[id];
    selected.delete(id);
    graphs = graphs.filter(item => item.id !== id);
    try { await refresh(); } catch { notice("图谱已删除，列表刷新失败，请点击刷新", true); return; }
    notice("已删除图谱及其全部评审结果。");
  } finally {
    deletingGraphs.delete(id);
    renderCompare();
  }
}

function renderCompare(){
  const scenario=$('#scenario').value;
  $('#graphs').innerHTML=graphs.length?graphs.map(g=>`<div class="graph-row"><input type="checkbox" data-graph="${esc(g.id)}" ${selected.has(g.id)?'checked':''}><div><strong>${esc(g.name)}</strong><small>${g.claim_count} claims · ${g.document_count} 文献 · ${esc(g.snapshot_hash.slice(0,10))}</small></div>${badge(g.latest_run?.status||'未评审',g.latest_run?.report?.score_complete?'':'warning')}<button type="button" class="danger graph-delete" data-delete-graph="${esc(g.id)}" ${(deletingGraphs.has(g.id) || ['queued', 'running'].includes(g.latest_run?.status)) ? 'disabled' : ''}>删除</button></div>`).join(''):'<div class="empty">还没有图谱。先导入一个快照。</div>';
  $('#graphs').querySelectorAll('[data-graph]').forEach(c=>c.onchange=()=>{c.checked?selected.add(c.dataset.graph):selected.delete(c.dataset.graph);renderCompare();});
  $('#graphs').querySelectorAll('[data-delete-graph]').forEach(button => {
    button.onclick = () => guarded(() => deleteGraph(button.dataset.deleteGraph, button));
  });
  const chosen=graphs.filter(g=>selected.has(g.id));renderRadar(chosen);
  $('#scoretable').innerHTML=`<table><thead><tr><th>图谱</th><th>综合评分</th><th>机器综合分</th><th>金标准 P / R / F1</th><th>人工分 / 有效权重</th><th>已测权重</th>${Object.values(labels).map(l=>`<th>${l}</th>`).join('')}<th>适用性</th></tr></thead><tbody>${chosen.map(g=>{
    const r=g.latest_run?.report,c=r?.scenarios?.[scenario],h=r?.human;
    return `<tr><td>${esc(g.name)}</td><td>${score(c?.score??c?.provisional)} ${c&&c.status!=='complete'?badge('暂定','warning'):''}</td><td>${score(r?.machine_scenarios?.[scenario]?.score??r?.machine_scenarios?.[scenario]?.provisional)}</td><td title="${esc(goldTitle(r?.gold))}">${goldCell(r?.gold)}</td><td>${score(h?.metrics?.score)} / ${h?(100*h.effective_weight).toFixed(1)+'%':'—'}</td><td>${c?(100*c.measured_weight).toFixed(0)+'%':'—'}</td>${Object.keys(labels).map(k=>`<td title="${esc(r?.dimension_details?.[k]?.reason||'尚未评估')}">${score(r?.dimensions?.[k])}</td>`).join('')}<td>${badge(c?.suitability||'待验证',c?.suitability==='适用'?'':c?.suitability==='不适用'?'danger':'warning')}</td></tr>`;
  }).join('')}</tbody></table>`;
  const runs=chosen.map(g=>g.latest_run?.report).filter(Boolean),same=field=>new Set(runs.map(r=>r[field])).size<=1;
  $('#comparability').textContent=chosen.length<2?'选择多个图谱，可比较相同语料上的不同抽取系统。':`语料一致：${same('corpus_hash')?'是':'否，结果不宜直接排名'}；范围/本体一致：${same('policy_hash')?'是':'否'}；模型一致：${same('model')?'是':'否'}；评分版本一致：${same('scoring_version')?'是':'否'}；提示词版本一致：${same('prompt_version')?'是':'否'}；已完成证据评分：${runs.filter(r=>r.score_complete).length}/${chosen.length}；${goldComparability(runs)}暂定分保留已测范围，不能视为完整全图评测。`;
}
function renderRadar(chosen){const dims=Object.keys(labels),cx=230,cy=200,r=135;const point=(i,v)=>[cx+Math.sin(i*Math.PI/3)*r*v/100,cy-Math.cos(i*Math.PI/3)*r*v/100];const pts=v=>dims.map((_,i)=>point(i,v).join(',')).join(' ');let svg=`<svg viewBox="0 0 460 400" role="img" aria-label="多图谱六维质量雷达图">${[20,40,60,80,100].map(v=>`<polygon points="${pts(v)}" fill="none" stroke="#dfe9e6"/>`).join('')}${dims.map((k,i)=>{const [x,y]=point(i,124),[ex,ey]=point(i,100);return `<line x1="${cx}" y1="${cy}" x2="${ex}" y2="${ey}" stroke="#e5eeeb"/><text x="${x}" y="${y+4}" text-anchor="middle" font-size="12" fill="#647c80">${labels[k]}</text>`;}).join('')}`;chosen.forEach((g,j)=>{const d=g.latest_run?.report?.dimensions;if(!d)return;const color=colors[j%colors.length];if(dims.every(k=>d[k]!==null&&d[k]!==undefined))svg+=`<polygon points="${dims.map((k,i)=>point(i,d[k]).join(',')).join(' ')}" fill="${color}" fill-opacity=".09" stroke="${color}" stroke-width="2"/>`;else dims.forEach((k,i)=>{const next=(i+1)%6;if(d[k]!=null&&d[dims[next]]!=null){const a=point(i,d[k]),b=point(next,d[dims[next]]);svg+=`<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" stroke="${color}" stroke-width="2" stroke-dasharray="5 4"/>`;}});dims.forEach((k,i)=>{if(d[k]!=null){const [x,y]=point(i,d[k]);svg+=`<circle cx="${x}" cy="${y}" r="4" fill="${color}"><title>${esc(g.name)} · ${labels[k]} ${score(d[k])}</title></circle>`;}});});svg+='</svg>';$('#radar').innerHTML=svg;$('#legend').innerHTML=chosen.map((g,i)=>`<span><span class="dot color-${i%colors.length}"></span>${esc(g.name)}</span>`).join('');}
async function readDocuments() {
  const documents = [], source_files = [];
  const input = $('#source-map').value.trim();
  const mapping = input ? JSON.parse(input) : {};
  if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) {
    throw Error('文献 ID 映射须为 JSON 对象。');
  }
  let sourceBytes = 0;
  for (const file of $('#sources').files) {
    if (/\.json$/i.test(file.name)) {
      const value = JSON.parse(await file.text());
      documents.push(...(Array.isArray(value) ? value : value.documents || [value]));
      continue;
    }
    sourceBytes += file.size;
    if (sourceBytes > 32 * 1024 * 1024) throw Error(importErrors.SOURCE_UPLOAD_TOO_LARGE);
    const content = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
      reader.onerror = () => reject(Error('无法读取原文文件。'));
      reader.readAsDataURL(file);
    });
    const item = {filename: file.name, content};
    if (Object.hasOwn(mapping, file.name)) item.document_id = mapping[file.name];
    source_files.push(item);
  }
  return {documents, source_files, source_complete: $('#source-complete').checked};
}
on('#import-json',async()=>{const files=[...$('#files').files],raw=$('#json').value.trim();if(!files.length&&!raw)throw Error('请选择JSON文件或粘贴内容');const {documents,source_files,source_complete}=await readDocuments();const extras={source_files,source_complete};if(documents.length)extras.documents=documents;if($('#scope').value.trim())extras.scope=$('#scope').value.trim();if($('#mapping').value.trim())extras.mapping=JSON.parse($('#mapping').value);if($('#ontology').files[0])extras.ontology=JSON.parse(await $('#ontology').files[0].text());const inputs=files.length?await Promise.all(files.map(async f=>({name:f.name,payload:JSON.parse(await f.text())}))):[{name:'',payload:JSON.parse(raw)}];let count=0;try{for(const input of inputs){await api('/api/graphs',{...extras,payload:input.payload,name:[$('#graph-name').value.trim(),input.name].filter(Boolean).join(' · ')});count++;}}finally{await refresh();}notice(`已创建 ${count} 个图谱快照。`);switchTab('compare');});
on('#load-kbs',async()=>{const v=await api('/api/litkg/knowledge-bases');$('#kb').innerHTML=(v.knowledge_bases||[]).map(k=>`<option value="${Number(k.id)}">${esc(k.name)} · ${Number(k.claim_count||0)} claims</option>`).join('');if(!$('#kb').value)notice('本机 LitKG 暂无知识库。');});
on('#import-local', async () => {
  if(!$('#kb').value)throw Error('请先加载并选择知识库');
  const button = $('#import-local');
  button.disabled = true;
  notice('正在导出快照并关联原文，请等待…');
  try {
    const result=await api('/api/import/litkg',{knowledge_base_id:Number($('#kb').value),name:$('#local-name').value.trim(),scope:$('#local-scope').value.trim()});await refresh();const sources=result.original_sources||{};const attached=sources.attached||0;const missing=Object.values(sources).reduce((total,n)=>total+n,0)-attached;notice("导入成功。已关联原始 PDF："+attached+"；未关联："+missing);switchTab('compare');
  } finally {
    button.disabled = false;
  }
});
const stageNames={extraction:'独立重抽取',fidelity:'声明核查',rubric:'声明核查',matching:'反向匹配',match_audit:'匹配抽查'};
function renderRunProgress(p){
  const box=$('#run-progress');if(!box)return;
  if(!p){box.textContent='';return;}
  const known=Number.isFinite(p.done)&&p.total>0;
  box.textContent=`当前阶段：${stageNames[p.stage]||p.stage}${known?` ${p.done} / ${p.total}（${(100*p.done/p.total).toFixed(1)}%）`:''} · 已发模型请求 ${p.requests}`;
}
async function renderAudit(){
  $('#cancel-run').disabled = true;
  const g=currentGraph('#audit-graph');if(!g){$('#audit-result').textContent='请先导入图谱。';$('#dimension-scores').innerHTML='';return;}
  if (auditPage.graph !== g.id) {
    auditPage = {graph: g.id, offset: 0};
  }
  const header = g.latest_run;
  const viewKey = JSON.stringify([g.id, header?.id, header?.updated_at, header?.cancel_requested,
                                  g.review_revision, g.round_count, auditPage.offset]);
  if (auditViewKey === viewKey) { renderRunProgress(header?.report?.progress); return; }
  const load = ++auditLoadVersion;
  const response = header ? await api('/api/graphs/' + encodeURIComponent(g.id) + '/report?offset=' + auditPage.offset) : {run: null};
  if (load !== auditLoadVersion || currentGraph('#audit-graph')?.id !== g.id) return;
  const run = response.run;
  const r = run?.report;
  $('#cancel-run').disabled = !run?.id || !!run.cancel_requested || !['queued', 'running'].includes(run.status);
  $('#run-llm').disabled=!config.llm_configured||['queued','running'].includes(run?.status);
  $('#run-auto').disabled=['queued','running'].includes(run?.status);
  $('#llm-note').textContent=(config.llm_configured?`模型：${config.model}；评分量表缺项时会单独补评。`:'尚未配置 LLM：可进行本体检测与人工评审。')+(config.gold_directory_configured||config.gold_sets?` 金标准：服务器文件 ${config.gold_files} 个、已导入 ${config.gold_sets} 个，评审时自动评测对齐的文献。`:' 未配置金标准目录（QC_GOLD_DIR），评审不含金标准评测。');
  const errorEvents = r?.errors ?? [];
  const invalidVerdicts = new Set(errorEvents.filter(e => e.code === "INVALID_ASSESSMENT" && e.claim_id != null).map(e => String(e.claim_id)));
  for (const id of r?.preview?.failed_claim_ids ?? []) invalidVerdicts.add(id);
  const isFailedVerdict = a => a.verdict === 'INSUFFICIENT_EVIDENCE' && a.rationale === "无效标签、无效证据或不满足判定前置条件" && invalidVerdicts.has(String(a.claim_id));
  const reviewedClaims = r?.preview?.reviewed ?? new Set((r?.assessments ?? []).filter(a => !isFailedVerdict(a)).map(a => String(a.claim_id))).size;
  const failedBlocks = r?.preview?.failed_blocks ?? new Set(errorEvents.filter(e => e.code === 'INVALID_OR_UNREVIEWED_BLOCK' && e.doc_id != null && e.block_id != null).map(e => JSON.stringify([String(e.doc_id), String(e.block_id)]))).size;
  const page = r?.preview;
  const canGoBack = page && page.offset > 0;
  const canGoForward = page && page.offset + page.size < page.assessments;
  const pageButtons = page && page.assessments ? [
    '<button type="button" data-report-offset="' + Math.max(0, page.offset - page.size) + '"' + (canGoBack ? '' : ' disabled') + '>' + "上一页" + '</button>',
    ' ' + (page.offset + 1) + '-' + Math.min(page.assessments, page.offset + page.size) + ' / ' + page.assessments + ' ',
    '<button type="button" data-report-offset="' + (page.offset + page.size) + '"' + (canGoForward ? '' : ' disabled') + '>' + "下一页" + '</button>'
  ].join('') : '';
  $('#audit-result').innerHTML=run?`${badge(run.status)} ${r?.gate?badge(r.gate,r.gate==='PASS'?'':'warning'):''}<p class="muted">${r?.evaluation_status==='completed_with_gaps'?'任务已执行结束，但部分证据或评分尚未完成；具体原因见各维度。':''}</p><div class="stats"><div><span class="score">${reviewedClaims}</span><small>已审 / ${g.claim_count} 条</small></div><div><span class="score">${score(r?.machine_dimensions?.correctness??r?.dimensions?.correctness)}</span><small>机器正确性</small></div><div><span class="score">${score(r?.human?.metrics?.score)}</span><small>人工汇总分 · ${r?.human?.metrics?.reviewer_count??0} 位评审员</small></div><div><span class="score">${score(r?.dimensions?.correctness)}</span><small>融合后的正确性</small></div></div>${r?.human?`<p class="muted">人工 ${r.human.rounds} 轮 · 已判 ${r.human.metrics.decided}/${r.human.sampled_unique_claims} 个抽样claim · 有效权重 ${(r.human.effective_weight*100).toFixed(1)}% · 分歧 ${r.human.metrics.disagreements} 条。人工样本不会补齐未审原文。</p>`:''}<div>未完成 claim ${Math.max(0, g.claim_count - reviewedClaims)} / 失败 block ${failedBlocks}</div><div id="run-progress"></div>${r?.reused ? `<div>本次复用上次未完成评审：候选 ${r.reused.candidates}、判定 ${r.reused.assessments}、匹配 ${r.reused.matches}</div>` : ''}${run.cancel_requested && ['queued', 'running'].includes(run.status) ? `<p>${esc("已请求停止，正在等待当前请求结束")}</p>` : ''}${pageButtons ? `<div>${pageButtons} <small>${esc("列表分页加载，完整报告可通过导出查看")}</small></div>` : ''}${run.error?`<p>${esc(importError(run.error))}</p>`:''}${r?.errors?.length?`<details><summary>${(page?.errors ?? errorEvents.length)} 个错误事件 / 错误</summary><pre>${esc(JSON.stringify({summary:r.failure_summary,errors:r.errors},null,2))}</pre></details>`:''}`:'<p class="muted">尚未运行评审。</p>';
  $('#dimension-scores').innerHTML=Object.entries(labels).map(([k,label])=>{
    const d=r?.dimension_details?.[k],v=r?.dimensions?.[k];
    return `<div class="dimension-card"><h3>${label}</h3><div class="score">${score(v)}</div>${badge(v==null?'缺少评分依据':d?.status==='complete'?'已评分':'范围内暂定分',v==null?'warning':'')}<p>${esc(d?.reason||'运行原文LLM评审后提供该维度的分数和依据。')}</p>${d?.coverage!=null?`<small>评估覆盖 ${(100*d.coverage).toFixed(1)}% · ${d.evaluated??0}/${d.total??'—'}</small>`:''}<details><summary>计分依据</summary><pre>${esc(JSON.stringify(d||{},null,2))}</pre></details></div>`;
  }).join('');
  renderRunProgress(['queued','running'].includes(header?.status) ? header?.report?.progress ?? r?.progress : r?.progress);
  renderGoldSummary(r);
  $('#findings').innerHTML=r?`<div class="scroll"><table><thead><tr><th>Claim / 对象</th><th>判定</th><th>领域 / 粒度</th><th>理由</th></tr></thead><tbody>${(r.assessments||[]).map(a=>`<tr><td>${esc(a.claim_id)}</td><td>${isFailedVerdict(a) ? badge("未完成评估", 'warn') : badge(verdicts[a.verdict]||a.verdict,a.verdict==='SUPPORTED'?'':'warning')}</td><td>${score(a.specialization)} / ${score(a.granularity)}</td><td class="wrap">${esc(isFailedVerdict(a) ? "未获得通过校验的判定" : a.rationale)}<details><summary>证据及量表</summary><pre>${esc(JSON.stringify({evidence:a.evidence,rubric:(r.dimension_assessments||[]).find(v=>v.claim_id===a.claim_id)},null,2))}</pre></details></td></tr>`).join('')}${(r.ontology?.findings||[]).map(f=>`<tr><td>${esc(f.target)}</td><td>${badge(f.rule,'danger')}</td><td>—</td><td class="wrap">${esc(f.message)}</td></tr>`).join('')}</tbody></table></div>`:'';
  $('#omissions').innerHTML=r?`<pre>${esc(JSON.stringify(r.proxies||{},null,2))}</pre><div class="scroll"><table><thead><tr><th>候选</th><th>匹配</th><th>理由</th></tr></thead><tbody>${(r.matches||[]).map(m=>{const c=r.candidates.find(c=>c.id===m.candidate_id);return `<tr><td class="wrap">${esc(c?`${c.subject} — ${c.predicate} → ${c.object}`:m.candidate_id)}<details><summary>来源证据</summary><pre>${esc(JSON.stringify(c?.evidence||[],null,2))}</pre></details></td><td>${esc(m.status)}</td><td class="wrap">${esc(m.rationale)}</td></tr>`;}).join('')}</tbody></table></div><details><summary>实体合并 / 拆分疑点与文献覆盖</summary><pre>${esc(JSON.stringify({identity_issues:r.identity_issues,coverage:r.document_coverage},null,2))}</pre></details>`:'';
  document.querySelectorAll('[data-report-offset]').forEach(button => {
    button.onclick = () => guarded(() => {
      auditPage.offset = Number(button.dataset.reportOffset);
      return renderAudit();
    });
  });
  auditViewKey = viewKey;
}
on('#cancel-run', async () => {
  const run = currentGraph('#audit-graph')?.latest_run;
  if (!run?.id || run.cancel_requested || !['queued', 'running'].includes(run.status)) return;
  const button = $('#cancel-run');
  button.disabled = true;
  try {
    await api('/api/runs/' + encodeURIComponent(run.id) + '/cancel', {});
    notice("已请求停止，正在等待当前请求结束");
    await refresh();
  } catch (error) {
    button.disabled = false;
    throw error;
  }
});
for(const [id,mode] of [['#run-auto','automatic'],['#run-llm','llm']])on(id,async()=>{const g=currentGraph('#audit-graph');if(!g)throw Error('请先导入图谱');await api(`/api/graphs/${g.id}/runs`,mode==='llm'?{mode,fresh:$('#run-fresh').checked}:{mode});notice(mode==='llm'?'原文评审已排队，可切换页面；进度与结果会保存。':'本地约束检测已开始。');await refresh();});
on('#fork',async()=>{const g=currentGraph('#audit-graph');if(!g)throw Error('请先选择图谱');const old=(await api(`/api/graphs/${g.id}`)).graph;const scope=$('#fork-scope').value.trim()||old.policy.scope;if(!scope)throw Error('请填写抽取范围');const payload={graph:{nodes:old.nodes,claims:old.claims},documents:old.documents,policy:{...old.policy,scope},metadata:{...old.metadata,parent_snapshot:old.snapshot_hash}};if($('#fork-complete').checked)payload.documents.forEach(d=>d.parsing_status='complete');await api('/api/graphs',{name:g.name+' · 补充核验',payload});await refresh();notice('已创建补充核验快照；请对新快照重新评审。');});
on('#export',async()=>{const g=currentGraph('#audit-graph');if(!g)throw Error('请先选择图谱');const v=await api(`/api/graphs/${g.id}/export`);const blob=new Blob([JSON.stringify(v,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=`quality-${g.id}.json`;a.click();URL.revokeObjectURL(url);});
async function renderSample(){
  const load = ++sampleLoadVersion;
  const g=currentGraph('#human-graph');if(!g)return;
  const round=roundByGraph[g.id],state=await api(`/api/graphs/${g.id}/sample${round?'?round_id='+encodeURIComponent(round):''}`);
  if (load !== sampleLoadVersion || currentGraph('#human-graph')?.id !== g.id) return;
  humanState = state;
  $('#review-round').innerHTML=state.rounds.map(r=>`<option value="${esc(r.id)}">${esc(r.name)} · ${r.claim_ids.length}条 · 已评${r.metrics.reviewed}</option>`).join('');
  if(!state.sample){$('#sample-info').textContent='尚未创建评审轮次。';$('#sample-list').innerHTML='';$('#claim-detail').innerHTML='';activeClaim=null;return;}
  roundByGraph[g.id]=state.sample.id;$('#review-round').value=state.sample.id;
  const m=state.metrics;
  $('#sample-info').innerHTML=`<p>当前轮次：${esc(state.sample.name)} · 固定样本 ${state.sample.claim_ids.length} 条</p><p class="muted">累计 ${state.rounds.length} 轮 · ${m.reviewer_count} 位评审员 · 已评 ${m.reviewed} 个claim · 人工分 ${score(m.score)} · 有效意见 ${m.active_votes} 条 · 历史提交 ${m.history_count} 次 · 分歧 ${m.disagreements} 条</p><p class="muted">严格一致支持率 ${m.strict_support_rate==null?'—':(m.strict_support_rate*100).toFixed(1)+'%'} · Wilson 95% ${m.wilson_95?m.wilson_95.map(v=>(v*100).toFixed(1)+'%').join(' – '):'—'}。每人每条claim仅最新意见参与计分，其他历史留档。</p><details><summary>所有轮次、多人意见与历史记录</summary><pre>${esc(JSON.stringify({rounds:state.rounds,consensus:state.consensus,history:state.history},null,2))}</pre></details>`;
  $('#sample-list').innerHTML=state.sample.claim_ids.map((id,i)=>{const c=state.consensus.find(c=>c.claim_id===id);return `<button data-claim="${esc(id)}" class="${activeClaim===id?'selected':''}">${i+1}. ${esc(id)}${c?' · '+score(c.score)+'分 / '+c.reviewers+'人':''}${c?.disagreement?' ⚑':''}</button>`;}).join('');
  $('#sample-list').querySelectorAll('[data-claim]').forEach(b=>b.onclick=()=>guarded(()=>showClaim(g.id,b.dataset.claim)));
}
async function showClaim(gid,cid){
  const load = ++claimLoadVersion;
  activeClaim=cid;const v=await api(`/api/graphs/${gid}/claims/${encodeURIComponent(cid)}`);
  if (load !== claimLoadVersion || currentGraph('#human-graph')?.id !== gid) return;
  const verdictLabels={supported:'正确',partial:'部分正确',incorrect:'错误',uncertain:'证据不足'},c=humanState?.consensus.find(c=>c.claim_id===cid);
  $('#claim-detail').innerHTML=`<div class="claim-label">${esc(displayClaim(v.claim))}</div><details><summary>完整声明与限定条件</summary><pre>${esc(JSON.stringify(v.claim,null,2))}</pre></details>${v.evidence.length?v.evidence.map(e=>{
    const text=e.block?.text,ref=e.reference,a=e.anchor;
    const highlighted=text===undefined?esc(ref.quote||ref.sentence||'未导入原文'):a?esc(text.slice(0,a.start))+'<mark>'+esc(text.slice(a.start,a.end))+'</mark>'+esc(text.slice(a.end)):esc(text);
    return `<div class="evidence-block">${badge(e.verified?'锚点已校验':'未定位',e.verified?'':'warning')} <span class="muted">文献 ${esc(a?.doc_id||ref.doc_id||ref.document_id||e.block?.doc_id)} · 页 ${esc(a?.page||ref.page||e.block?.page||'未知')} · 块 ${esc(a?.block_id||ref.block_id||ref.chunk_id||e.block?.id)} · ${esc(ref.section||e.block?.section||'')}${e.block?.source_origin?' · 原文 '+esc(e.block.source_filename||''):''}</span><div class="source">${highlighted}</div>${e.warning?`<p class="muted">${esc(e.warning)}</p>`:''}</div>`;
  }).join(''):'<p class="muted">缺少原文。可标为证据不足，或补齐来源后创建新快照。</p>'}<h3>各评审员当前意见 · 汇总 ${score(c?.score)} 分</h3><div class="scroll"><table><thead><tr><th>评审员</th><th>判定</th><th>依据</th></tr></thead><tbody>${(c?.opinions||[]).map(o=>`<tr><td>${esc(o.reviewer)}</td><td>${esc(verdictLabels[o.verdict])}</td><td class="wrap">${esc(o.note)}</td></tr>`).join('')}</tbody></table></div><div class="review-form"><label>我的判定<select id="human-verdict"><option value="supported">正确：原文完整支持</option><option value="partial">部分正确：存在限定条件或语义偏移</option><option value="incorrect">错误：原文不支持或明确反证</option><option value="uncertain">证据不足 / 无法判定</option></select></label><label>评审依据<textarea id="human-note" maxlength="6000" placeholder="记录证据与判定理由"></textarea></label><button id="save-review" class="primary">保存本轮判定并更新总分</button></div>`;
  const mine=c?.opinions.find(o=>o.reviewer===$('#reviewer').value.trim());if(mine){$('#human-verdict').value=mine.verdict;$('#human-note').value=mine.note;}
  on('#save-review',async()=>{
    await api(`/api/graphs/${gid}/reviews`,{claim_id:cid,reviewer:$('#reviewer').value,verdict:$('#human-verdict').value,note:$('#human-note').value,round_id:roundByGraph[gid]});
    notice('判定已保存；多人意见和历史保留，综合评分已更新。');await refresh();await showClaim(gid,cid);
  });
  await renderSample();
}
on('#sample',async()=>{const g=currentGraph('#human-graph');if(!g)throw Error('请先选择图谱');const state=await api(`/api/graphs/${g.id}/sample`,{adaptive:true});roundByGraph[g.id]=state.sample.id;await renderSample();notice('当前轮次样本已固定，其他评审员可独立提交意见。');});
on('#new-round',async()=>{const g=currentGraph('#human-graph');if(!g)throw Error('请先选择图谱');const state=await api(`/api/graphs/${g.id}/rounds`,{name:$('#round-name').value,adaptive:true});roundByGraph[g.id]=state.sample.id;activeClaim=null;$('#claim-detail').innerHTML='';await refresh();notice('已新增评审轮次；每轮最多15条，历史样本和意见保留。');});
$('#audit-graph').onchange=()=>guarded(renderAudit);$('#human-graph').onchange=()=>{activeClaim=null;$('#claim-detail').innerHTML='';guarded(renderSample);};$('#scenario').onchange=renderCompare;on('#refresh',refresh);
guarded(async()=>{config=await api('/api/config');$('#connection').textContent=config.llm_configured?'模型已配置':'本地检测可用';$('#scenario').innerHTML=Object.entries(config.scenarios).map(([k,v])=>`<option value="${k}">${esc(v.name)}</option>`).join('');$('#scenario').value='field_review';await refresh();});
$('#review-round').onchange=()=>{const g=currentGraph('#human-graph');if(g)roundByGraph[g.id]=$('#review-round').value;activeClaim=null;$('#claim-detail').innerHTML='';guarded(renderSample);};
$('#reviewer').value=localStorage.getItem('qc.reviewer')||'';$('#reviewer').onchange=()=>{localStorage.setItem('qc.reviewer',$('#reviewer').value);const g=currentGraph('#human-graph');if(g&&activeClaim)guarded(()=>showClaim(g.id,activeClaim));};

// ---- Gold-standard evaluation: runs inside every review; shown with the review and in the comparison
const pct=v=>v===null||v===undefined?'—':(100*v).toFixed(1);
const prfCell=m=>m?`${pct(m.precision)} / ${pct(m.recall)} / ${pct(m.f1)} <span class="muted">(tp ${m.tp}, pred ${m.n_pred}, gold ${m.n_gold})</span>`:'—';
const ciCell=c=>c&&c.low!==null&&c.low!==undefined?`[${pct(c.low)}, ${pct(c.high)}]`:'—';
const goldStatus={applied:'已计入评分',not_applicable:'没有对齐的文献',no_gold_sets:'没有金标准',failed:'金标准评测失败'};
const profileSource={'policy.gold_profile':'快照策略指定','metadata.system':'按来源系统','metadata.source':'按来源系统',default:'默认'};
Object.assign(importErrors,{GOLD_PAYLOAD_INVALID:'金标准文件格式无效，或与所选类型不符。',GOLD_KIND_INVALID:'金标准类型须为 BioRED 或 DiMB-RE。',GOLD_ENTITY_OFFSET_INVALID:'金标准实体偏移与文本不一致。',GOLD_DUPLICATE_DOCUMENT:'金标准包含重复文献 ID。',GOLD_PROFILE_NOT_FOUND:'快照策略 gold_profile 指定的映射档案不存在。',GOLD_PROFILE_INVALID:'快照策略 gold_profile 不是有效的档案名。',GOLD_PROFILE_BENCHMARK_MISSING:'映射档案没有此金标准的映射。',GOLD_FILE_INVALID:'金标准文件名无效。',GOLD_FILE_NOT_FOUND:'服务器上找不到该金标准文件。',GOLD_FILE_TOO_LARGE:'金标准文件过大。',GOLD_FILE_UNREADABLE:'无法读取金标准文件。',GOLD_REVIEW_FAILED:'金标准评测出错'});
function goldCell(g){if(!g)return '—';if(g.status!=='applied')return `<span class="muted">${esc(goldStatus[g.status]||g.status)}</span>`;const p=g.pooled;return `${pct(p.precision)} / ${pct(p.recall)} / ${pct(p.f1)}`;}
function goldTitle(g){if(!g)return '该报告没有金标准评测；重新运行评审后提供';if(g.status!=='applied')return goldStatus[g.status]||g.status;const p=g.pooled;return `${p.sets.join('、')} · tp ${p.tp} / pred ${p.n_pred} / gold ${p.n_gold} · 可判定 claim ${p.judged_claims}/${p.total_claims} · 覆盖文献 ${p.aligned_graph_documents}/${p.graph_documents}`;}
function goldComparability(runs){const applied=runs.filter(r=>r.gold?.status==='applied');if(!applied.length)return '';
  const key=r=>JSON.stringify((r.gold.sets||[]).filter(s=>s.pooled).map(s=>[s.gold_hash,s.aligned_gold_documents_hash]).sort());
  const profiles=new Set(applied.map(r=>r.gold.profile?.name));
  return `金标准评测 ${applied.length}/${runs.length} 个图谱，金标准与对齐文献${applied.length===runs.length&&new Set(applied.map(key)).size===1?'一致':'不一致，P / R / F1 不宜直接比较'}（映射档案：${[...profiles].map(esc).join('、')}）；`;}
function goldModeRows(set){const rows=Object.entries(set.modes||{}).map(([mode,m])=>{const primary=mode===set.primary_mode?' '+badge('计分'):'';const cal=set.calibration?.[mode];
    const calText=cal?`${pct(cal.p_supported_given_tp.value)}% (n=${cal.p_supported_given_tp.n}) / ${pct(cal.p_supported_given_fp.value)}% (n=${cal.p_supported_given_fp.n})`:'—';
    const cells=set.kind==='biored'?`<td>${prfCell(m.pair)}</td><td>${prfCell(m.pair_type)}</td><td>${ciCell(m.f1_ci)}</td><td>${pct(m.endpoint_alignment.coverage)}% <span class="muted">(${m.endpoint_alignment.resolved}/${m.endpoint_alignment.total}，歧义 ${m.endpoint_alignment.ambiguous})</span></td>`
      :`<td>${prfCell(m.relation_pair)}</td><td>${prfCell(m.relation_type)}</td><td>factuality ${pct(m.factuality.accuracy)} (n=${m.factuality.n})</td><td>${pct(m.location_coverage.coverage)}% <span class="muted">(${m.location_coverage.located}/${m.location_coverage.considered})</span></td>`;
    return `<tr data-gold-eval="${esc(set.gold_eval_id||'')}" data-gold-mode="${esc(mode)}" class="clickable"><td>${esc(set.name)}${set.pooled===false?' '+badge('未重复计入','warning'):''}</td><td>${esc(mode)}${primary}</td>${cells}<td>${calText}</td></tr>`;});
  return rows.join('');}
function renderGoldSummary(r){
  const g=r?.gold;$('#gold-detail').innerHTML='';
  if(!r){$('#gold-summary').innerHTML='<p class="muted">尚未运行评审。</p>';return;}
  if(!g){$('#gold-summary').innerHTML='<p class="muted">该报告生成于金标准自动评测之前。重新运行评审即可补上；“仅运行本地约束检测”也会执行金标准评测，并且不调用模型。</p>';return;}
  let html=`<p>${badge(goldStatus[g.status]||g.status,g.status==='applied'?'':'warning')} ${g.profile?badge('映射档案 '+g.profile.name+' · '+(profileSource[g.profile.source]||g.profile.source)):''} ${badge(g.version||'')}</p>`;
  if(g.status==='no_gold_sets')html+='<p class="muted">服务器金标准目录中没有 gold.*.json（用 benchmarks/prepare.py 生成），也没有上传的金标准集。六维评分未受影响。</p>';
  if(g.status==='not_applicable')html+=`<p class="muted">已检查 ${g.available_sets} 个金标准集；图谱文献与其中任何一个都对不上（按 external_id → 标题 → id 对齐）。六维评分未受影响。</p>`;
  if(g.status==='failed')html+=`<p class="muted">${esc(importError(g.code))}。六维评分未受影响。</p>`;
  if(g.pooled){const p=g.pooled,f=r.gold_fusion||{};
    html+=`<div class="stats"><div><span class="score">${pct(p.precision)}</span><small>金标准 precision</small></div><div><span class="score">${pct(p.recall)}</span><small>金标准 recall</small></div><div><span class="score">${pct(p.f1)}</span><small>F1 · tp ${p.tp} / pred ${p.n_pred} / gold ${p.n_gold}</small></div></div>`;
    html+=`<p class="muted">计入评分：${p.sets.map(esc).join('、')}（BioRED 取 mention 模式“关系对+类型”，DiMB-RE 取 relaxed“关系类型”）。能由金标准判定的 claim ${p.judged_claims}/${p.total_claims}（${pct(p.claim_coverage)}%），金标准覆盖的图谱文献 ${p.aligned_graph_documents}/${p.graph_documents}（${pct(p.document_coverage)}%）。</p>`;
    html+=['correctness','completeness'].map(k=>{const x=f[k];if(!x)return '';const text=x.method==='machine_only'?'金标准没有可用值，保持机器评分':x.method==='gold_only'?`机器评审未给出该维度，暂用金标准 ${score(x.gold_score)}`:`机器 ${score(x.machine_score)} → ${score(x.score)}（金标准 ${score(x.gold_score)}，有效权重 ${(100*x.effective_weight).toFixed(1)}%）`;return `<p>${labels[k]}：${text}</p>`;}).join('');}
  if(g.sets?.length){const biored=g.sets.filter(s=>s.kind==='biored'),dimbre=g.sets.filter(s=>s.kind==='dimbre');
    if(biored.length)html+=`<h3>BioRED</h3><div class="scroll"><table><thead><tr><th>金标准集</th><th>对齐模式</th><th>关系对 P / R / F1</th><th>关系对+类型 P / R / F1</th><th>F1 95% CI</th><th>端点对齐率</th><th>P(支持|TP) / P(支持|FP)</th></tr></thead><tbody>${biored.map(goldModeRows).join('')}</tbody></table></div>`;
    if(dimbre.length)html+=`<h3>DiMB-RE</h3><div class="scroll"><table><thead><tr><th>金标准集</th><th>匹配级别</th><th>关系对 P / R / F1</th><th>关系类型 P / R / F1</th><th>factuality</th><th>句子定位率</th><th>P(支持|TP) / P(支持|FP)</th></tr></thead><tbody>${dimbre.map(goldModeRows).join('')}</tbody></table></div>`;
    html+=`<p class="muted">对齐文献：${g.sets.map(s=>`${esc(s.name)} ${s.alignment.aligned}/${s.alignment.gold_documents}`).join('；')}。${g.sets.filter(s=>s.pooled===false).map(s=>esc(s.name)+'：'+esc(s.pool_note)).join('；')} 点击一行查看分类型指标、排除计数、校准混淆表与错误样本。</p>`;}
  const notes=[...(g.skipped||[]).filter(x=>x.reason!=='no_aligned_documents').map(x=>`${esc(x.name)}：${esc(importError(x.reason))}`),...(g.file_problems||[]).map(x=>`${esc(x.file)}：${esc(importError(x.code))}`)];
  if(notes.length)html+=`<p class="muted">未参与：${notes.join('；')}</p>`;
  $('#gold-summary').innerHTML=html;
  $('#gold-summary').querySelectorAll('[data-gold-eval]').forEach(tr=>tr.onclick=()=>{if(tr.dataset.goldEval)guarded(()=>showGoldEval(tr.dataset.goldEval,tr.dataset.goldMode));});}
function prfTable(title,rows){return `<h3>${esc(title)}</h3><table><thead><tr><th>标签</th><th>P</th><th>R</th><th>F1</th><th>tp</th><th>pred</th><th>gold</th></tr></thead><tbody>${Object.entries(rows||{}).map(([k,m])=>`<tr><td>${esc(k)}</td><td>${pct(m.precision)}</td><td>${pct(m.recall)}</td><td>${pct(m.f1)}</td><td>${m.tp}</td><td>${m.n_pred}</td><td>${m.n_gold}</td></tr>`).join('')}</tbody></table>`;}
function countsTable(title,obj){return `<h3>${esc(title)}</h3><table><tbody>${Object.entries(obj||{}).map(([k,v])=>`<tr><td>${esc(k)}</td><td>${esc(typeof v==='object'?JSON.stringify(v):v)}</td></tr>`).join('')}</tbody></table>`;}
function calibrationView(c){if(!c)return '<p class="muted">没有可用的原文 LLM 判定，未计算 QC 校准。</p>';const cols=Object.keys(c.confusion.TP);
  const sp=x=>x.rho===null?`— (n=${x.n})`:`${x.rho.toFixed(3)} (n=${x.n})`;
  return `<h3>QC 校准</h3><table><thead><tr><th>金标准</th>${cols.map(v=>`<th>${esc(verdicts[v]||v)}</th>`).join('')}</tr></thead><tbody>${['TP','FP'].map(row=>`<tr><td>${row}</td>${cols.map(v=>`<td>${c.confusion[row][v]}</td>`).join('')}</tr>`).join('')}</tbody></table><p>P(SUPPORTED|TP) = ${pct(c.p_supported_given_tp.value)}% (n=${c.p_supported_given_tp.n})；P(SUPPORTED|FP) = ${pct(c.p_supported_given_fp.value)}% (n=${c.p_supported_given_fp.n})</p><p>逐文档 Spearman：QC 正确性 vs 金标准 precision ${sp(c.spearman_correctness_vs_gold_precision)}；QC 完整性 vs 金标准 recall ${sp(c.spearman_completeness_vs_gold_recall)}</p><p class="muted">${esc(c.note)}</p>`;}
async function showGoldEval(id,mode){const v=await api(`/api/gold-evals/${id}`),r=v.report;const span=r.results.span,res=span||r.results[mode];
  const m=span?span.metrics[mode]:res.metrics,cal=span?span.calibration?.[mode]:res.calibration;
  let html=`<h3>${esc(r.gold_name)} · ${esc(mode)}</h3><p>${badge(r.version)} ${badge('档案 '+r.profile.name+' · '+r.profile.hash.slice(0,10))} ${badge('金标准 '+r.gold_hash.slice(0,10))} ${badge('快照 '+String(r.snapshot_hash).slice(0,10))} ${badge('审核级别 '+r.review_levels.join('+'))}</p>`;
  html+=countsTable('文献对齐',{...r.alignment,conflicts:undefined});
  html+=countsTable('claim 计数与排除',res.claims);
  if(span){html+=prfTable('按关系类型（'+mode+'）',m.per_type)+countsTable('句子定位',span.location);}
  else{html+=prfTable('按关系类型',m.per_type)+prfTable('按实体对类别（关系对+类型）',Object.fromEntries(Object.entries(m.per_entity_pair).map(([k,x])=>[k,x.pair_type])))+countsTable('按文档 macro 平均',Object.fromEntries(Object.entries(m.macro).map(([k,x])=>[k,Object.fromEntries(Object.entries(x).map(([n,y])=>[n,`${pct(y.value)} (n=${y.n})`]))])))+countsTable('端点对齐',m.endpoint_alignment);}
  html+=countsTable('映射规则命中',res.rule_hits);
  html+=calibrationView(cal);
  html+=`<p><button id="gold-errors">下载 FP / FN 错误样本</button></p><ul class="muted">${r.limitations.map(x=>`<li>${esc(x)}</li>`).join('')}</ul>`;
  $('#gold-detail').innerHTML=html;
  $('#gold-errors').onclick=()=>guarded(async()=>{const e=await api(`/api/gold-evals/${id}/errors`);const blob=new Blob([JSON.stringify(e,null,2)],{type:'application/json'}),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download=`gold-errors-${id}.json`;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});}
async function renderGoldSources(){const [f,s]=await Promise.all([api('/api/gold-files'),api('/api/gold-sets')]);
  const files=f.files.length?f.files.map(x=>`${esc(x.file)}（${esc(x.kind)}，${(x.bytes/1048576).toFixed(1)} MiB）`).join('、'):(f.directory_configured?'目录中还没有 gold.*.json，请先在服务器上运行 benchmarks/prepare.py':'未配置服务器金标准目录（QC_GOLD_DIR）');
  const sets=s.gold_sets.length?s.gold_sets.map(g=>`${esc(g.name)}（${esc(g.kind)}，${g.summary.documents} 篇 / ${g.summary.relations} 条关系）`).join('、'):'尚无（首次评审时自动导入服务器文件）';
  $('#gold-sources').innerHTML=`<p>服务器文件：${files}</p><p>已导入的金标准集：${sets}</p>`;}
on('#gold-import',async()=>{const file=$('#gold-file').files[0];if(!file)throw Error('请选择 gold.*.json 文件');const payload=JSON.parse(await file.text());
  const v=await api('/api/gold-sets',{kind:$('#gold-kind').value,name:$('#gold-name').value||file.name.replace(/\.json$/,''),payload});
  notice(v.created?`已导入金标准集（hash ${v.gold_hash.slice(0,12)}），下次评审起自动使用`:'相同内容的金标准集已存在，未重复导入');await renderGoldSources();});
