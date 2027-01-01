"use strict";

// Only this private JSON file is used as data storage. No token is bundled.
const REPO = "hopkh/code-snippets";
const PATH = "web/bookmark/bookmarks.json";
const BRANCH = "main";
const API = "https://api.github.com/repos/" + REPO + "/contents/" + PATH;
const KEY = "bookmark.github.v1:" + REPO + "/" + PATH;
const TTL = 5 * 60 * 1000;

const readCache = () => {
    try { return JSON.parse(localStorage.getItem(KEY + ":cache")) || null; }
    catch { return null; }
};
const copy = value => JSON.parse(JSON.stringify(value));
const makeId = () => crypto.randomUUID();
function validUrl(value) {
    const url = new URL(/^https?:\/\//i.test(value) ? value : "https://" + value);
    if (!["https:", "http:"].includes(url.protocol) || !url.hostname) throw Error("유효한 HTTP/HTTPS 주소를 입력하세요.");
    return url.href;
}
function normalize(input) {
    const list = Array.isArray(input) ? input : input?.categories;
    if (!Array.isArray(list)) throw Error("categories 배열이 있는 JSON 파일이 필요합니다.");
    const ids = new Set();
    const id = (value, kind) => {
        const result = value == null ? makeId() : String(value);
        if (!result || ids.has(kind + result)) throw Error("중복되거나 잘못된 ID가 있습니다.");
        ids.add(kind + result);
        return result;
    };
    const ordered = items => [...items].sort((a,b) => (Number(a.order)||0) - (Number(b.order)||0));
    return ordered(list).map((c, i) => {
        if (typeof c.name !== "string" || !Array.isArray(c.sites)) throw Error("잘못된 카테고리 형식입니다.");
        return {id:id(c.id,"c"),name:c.name,order:i,sites:ordered(c.sites.filter(s=>s && s.id!==null)).map((s,j)=>{
            if(typeof s.name!=="string" || typeof s.url!=="string") throw Error("잘못된 사이트 형식입니다.");
            const url = new URL(s.url);
            if(!["https:","http:"].includes(url.protocol)) throw Error("HTTP/HTTPS가 아닌 사이트 주소가 포함되어 있습니다.");
            return {id:id(s.id,"s"),name:s.name,url:s.url,order:j};
        })};
    });
}
function encode(value) {
    const bytes = new TextEncoder().encode(JSON.stringify(value,null,2)+"\n");
    let binary = "";
    for(let i=0;i<bytes.length;i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
    return btoa(binary);
}
function decode(content) {
    const bytes = Uint8Array.from(atob(content.replace(/\s/g,"")), c=>c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
}

document.addEventListener("DOMContentLoaded", () => {
    const $ = id => document.getElementById(id);
    for(const id of ["deleteModalTemplate","formModalTemplate"])
        document.body.appendChild($(id).content.cloneNode(true));

    let token = sessionStorage.getItem(KEY+":token") || localStorage.getItem(KEY+":token") || "";
    let cache = readCache();
    let missing = false;
    let busy = false;
    let retryTimer;
    let nextAllowed = Number(localStorage.getItem(KEY+":nextAllowed")) || 0;
    let queue = Promise.resolve();
    const hasLocks = !!navigator.locks;
    function locked(fn) {
        const run = async () => {
            busy = true; updateButtons();
            try {
                const saved = readCache();
                cache = saved;
                return await fn();
            } finally { busy = false; updateButtons(); }
        };
        const task = queue.then(()=>hasLocks ? navigator.locks.request(KEY,run) : run());
        queue = task.catch(()=>{});
        return task;
    }
    function status(msg, error=false) {
        $("syncStatus").textContent = msg;
        $("syncStatus").dataset.error = String(error);
    }
    function writeCache(value) {
        localStorage.setItem(KEY+":cache", JSON.stringify(value));
        cache = value;
    }
    function updateButtons() {
        $("addCategory").disabled = !cache || busy;
        $("syncButton").disabled = !token || busy;
        $("importButton").disabled = busy || !token || !missing || !!cache;
        $("emptyButton").hidden = !missing || !!cache;
        $("emptyButton").disabled = busy || !token;
        $("exportButton").disabled = !cache;
        $("discardButton").hidden = !cache?.pending;
        $("discardButton").disabled = busy;
        $("saveToken").disabled = busy;
        $("forgetToken").disabled = busy;
    }
    async function request(method, body) {
        if(!token) throw Error("GitHub 토큰을 설정하세요.");
        nextAllowed=Math.max(nextAllowed,Number(localStorage.getItem(KEY+":nextAllowed"))||0); if(Date.now()<nextAllowed) throw Error("API 제한 해제 후 다시 시도합니다.");
        const response = await fetch(API + (method==="GET" ? "?ref="+BRANCH : ""), {
            method, cache:"no-store", signal:AbortSignal.timeout(15000),
            headers:{Authorization:"Bearer "+token,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28",...(body?{"Content-Type":"application/json"}:{})},
            ...(body?{body:JSON.stringify(body)}:{})
        });
        if(!response.ok) {
            const detail=await response.json().catch(()=>({}));
            const limited=response.status===429 || (response.status===403 && (response.headers.get("x-ratelimit-remaining")==="0" || /rate limit/i.test(detail.message||"")));
            if(limited) {
                const retry=Number(response.headers.get("retry-after"))||0;
                const reset=Number(response.headers.get("x-ratelimit-reset"))*1000||0;
                nextAllowed=Math.max(Date.now()+Math.max(retry,60)*1000,reset+1000); localStorage.setItem(KEY+":nextAllowed",String(nextAllowed));
            }
            const error=Error(limited?"GitHub API 호출 제한: 잠시 후 재시도합니다.":response.status===401?"토큰이 만료되었거나 잘못되었습니다.":response.status===404?"데이터 파일 또는 저장소를 찾을 수 없습니다.":response.status===409||response.status===422?"다른 기기의 변경과 충돌했거나 저장이 거부되었습니다.": "GitHub 요청 실패 (HTTP "+response.status+")");
            error.status=response.status; error.limited=limited; throw error;
        }
        return response.json();
    }
    function schedule() {
        clearTimeout(retryTimer);
        if(!token || !cache?.pending || cache.conflict) return;
        retryTimer=setTimeout(()=>sync(true),Math.max(60000,nextAllowed-Date.now()));
    }
    async function sendPending() {
        if(!cache?.pending) return;
        if(cache.conflict) throw Error("동기화 충돌: JSON 내보내기로 변경을 백업한 뒤 미동기화 변경 취소를 선택하세요.");
        const snapshot=copy(cache);
        try {
            const response=await request("PUT",{
                message:"Update bookmarks",branch:BRANCH,
                content:encode({categories:snapshot.categories}),
                ...(snapshot.sha?{sha:snapshot.sha}:{})
            });
            if(!response.content?.sha) throw Error("저장 결과를 확인할 수 없습니다.");
            writeCache({...snapshot,sha:response.content.sha,pending:false,conflict:false,checkedAt:Date.now()});
            missing=false;
            status("동기화 완료 · "+new Date().toLocaleTimeString());
        } catch(error) {
            if([409,422].includes(error.status)) {
                // An ambiguous network failure may have saved the identical data.
                try {
                    const remote=await request("GET");
                    if(JSON.stringify(normalize(decode(remote.content)))===JSON.stringify(snapshot.categories)) {
                        writeCache({...snapshot,sha:remote.sha,pending:false,conflict:false,checkedAt:Date.now()});
                        status("동기화 완료"); return;
                    }
                } catch {}
                writeCache({...snapshot,conflict:true});
            }
            status("로컬 저장 완료 · GitHub 동기화 보류: "+error.message,true);
            schedule();
        }
    }
    function sync(force=false) {
        return locked(async()=>{
            if(cache) render();
            if(!token) {status(cache?"저장된 북마크 표시 중 · GitHub 연결 필요":"GitHub 설정에서 토큰을 입력하세요.");return;}
            if(cache?.pending) { await sendPending(); return; }
            if(!force && cache && Date.now()-cache.checkedAt<TTL) {
                status("캐시 사용 중 · 마지막 동기화 "+new Date(cache.checkedAt).toLocaleTimeString());return;
            }
            status("GitHub 동기화 중…");
            try {
                const result=await request("GET");
                if(!result.sha || typeof result.content!=="string") throw Error("지원되지 않는 데이터 응답입니다.");
                const categories=normalize(decode(result.content));
                writeCache({categories,sha:result.sha,checkedAt:Date.now(),pending:false,conflict:false});
                missing=false; render(); status("동기화 완료 · "+new Date().toLocaleTimeString());
            } catch(error) {
                missing=error.status===404 && !cache;
                status((cache?"캐시 표시 중 · ":"")+error.message+(missing?" 기존 데이터가 없다면 JSON 가져오기 또는 빈 목록 시작을 선택하세요.":""),true);
            }
        }).catch(e=>status(e.message,true));
    }
    function mutate(fn) {
        return locked(async()=>{
            if(!cache) throw Error("먼저 데이터 연결 또는 가져오기를 진행하세요.");
            const snapshot=copy(cache);
            fn(snapshot.categories);
            snapshot.categories.forEach((c,i)=>{c.order=i;c.sites.forEach((s,j)=>s.order=j);});
            writeCache({...snapshot,pending:true});
            render();
            if(token && !cache.conflict) await sendPending();
            else status("로컬 저장 완료 · 동기화 보류",true);
        }).catch(e=>{alert(e.message);throw e;});
    }
    function form({title,name="",url="",site=false,save}) {
        const modal=$("formModal"), nameInput=$("formModalInputName"), urlInput=$("formModalInputUrl");
        $("formModalTitle").textContent=title; nameInput.value=name; urlInput.value=url;
        $("urlGroup").style.display=site?"block":"none"; modal.style.display="block"; nameInput.focus();
        const close=()=>modal.style.display="none";
        $("cancelForm").onclick=close; modal.onclick=e=>{if(e.target===modal)close();};
        $("saveForm").onclick=async()=>{
            const n=nameInput.value.trim(); if(!n){alert("이름을 입력하세요.");return;}
            let u=""; if(site){try{u=validUrl(urlInput.value.trim());}catch{alert("유효한 URL을 입력하세요.");return;}}
            $("saveForm").disabled=true;
            try{await save(n,u);close();}catch{}finally{$("saveForm").disabled=false;}
        };
    }
    function confirmDelete(name,action) {
        const modal=$("deleteModal"); $("deleteModalText").textContent=name+"을(를) 삭제하시겠습니까?";
        modal.style.display="block"; const close=()=>modal.style.display="none";
        $("cancelDelete").onclick=close; modal.onclick=e=>{if(e.target===modal)close();};
        $("confirmDelete").onclick=async()=>{ $("confirmDelete").disabled=true;try{await action();close();}catch{}finally{$("confirmDelete").disabled=false;}};
    }
    function menu(root, actions) {
        const d=root.querySelector(".dropdown");
        d.querySelector(".dropdown-toggle").onclick=e=>{
            e.stopPropagation(); const active=d.classList.contains("active");
            document.querySelectorAll(".dropdown.active").forEach(v=>v.classList.remove("active"));
            if(!active)d.classList.add("active");
        };
        Object.entries(actions).forEach(([selector,fn])=>d.querySelector(selector).onclick=e=>{e.stopPropagation();d.classList.remove("active");if(!busy)fn();});
    }
    const category=(list,id)=>{const c=list.find(x=>x.id===id);if(!c)throw Error("카테고리가 삭제되었습니다.");return c;};
    function move(list,id,delta) {
        const i=list.findIndex(x=>x.id===id),j=i+delta;
        if(i>=0&&j>=0&&j<list.length)[list[i],list[j]]=[list[j],list[i]];
    }
    function render() {
        const parent=$("categoryList"); parent.replaceChildren();
        if(!cache){updateButtons();return;}
        for(const c of cache.categories) {
            const root=$("categoryTemplate").content.firstElementChild.cloneNode(true);
            root.querySelector("h2").textContent=c.name;
            menu(root,{
                ".add-site":()=>form({title:"사이트 추가",site:true,save:(name,url)=>mutate(list=>category(list,c.id).sites.push({id:makeId(),name,url}))}),
                ".edit-category":()=>form({title:"카테고리 수정",name:c.name,save:name=>mutate(list=>category(list,c.id).name=name)}),
                ".delete-category":()=>confirmDelete(c.name,()=>mutate(list=>{const i=list.findIndex(x=>x.id===c.id);if(i>=0)list.splice(i,1);})),
                ".move-up":()=>mutate(list=>move(list,c.id,-1)).catch(()=>{}),
                ".move-down":()=>mutate(list=>move(list,c.id,1)).catch(()=>{})
            });
            for(const s of c.sites){
                const row=$("siteTemplate").content.firstElementChild.cloneNode(true);
                row.querySelector(".site-name").textContent=s.name;row.querySelector(".site-url").textContent=s.url;
                row.style.cursor="pointer";row.onclick=e=>{if(!e.target.closest(".dropdown"))location.href=s.url;};
                menu(row,{
                    ".edit-site":()=>form({title:"사이트 수정",name:s.name,url:s.url,site:true,save:(name,url)=>mutate(list=>{
                        const target=category(list,c.id).sites.find(x=>x.id===s.id);if(!target)throw Error("사이트가 삭제되었습니다.");Object.assign(target,{name,url});
                    })}),
                    ".delete-site":()=>confirmDelete(s.name,()=>mutate(list=>{const sites=category(list,c.id).sites;const i=sites.findIndex(x=>x.id===s.id);if(i>=0)sites.splice(i,1);})),
                    ".move-up":()=>mutate(list=>move(category(list,c.id).sites,s.id,-1)).catch(()=>{}),
                    ".move-down":()=>mutate(list=>move(category(list,c.id).sites,s.id,1)).catch(()=>{})
                });
                root.querySelector(".site-list").append(row);
            }
            parent.append(root);
        }
        updateButtons();
    }
    function init(categories) {
        return locked(async()=>{
            if(cache || !missing || !token)throw Error("기존 데이터를 덮어쓰지 않도록 초기화가 차단되었습니다.");
            writeCache({categories,sha:null,checkedAt:0,pending:true,conflict:false});render();await sendPending();
        }).catch(e=>status(e.message,true));
    }
    $("addCategory").onclick=()=>form({title:"카테고리 추가",save:name=>mutate(list=>list.push({id:makeId(),name,sites:[]}))});
    $("connectButton").onclick=()=>{$("connectionPanel").hidden=!$("connectionPanel").hidden;};
    $("saveToken").onclick=()=>{
        const input=$("tokenInput"),value=input.value.trim();if(!value){alert("토큰을 입력하세요.");return;}
        token=value;nextAllowed=0;localStorage.removeItem(KEY+":nextAllowed");missing=false;
        localStorage.removeItem(KEY+":token");sessionStorage.removeItem(KEY+":token");
        ($("rememberToken").checked?localStorage:sessionStorage).setItem(KEY+":token",value);
        input.value="";$("connectionPanel").hidden=true;sync(true);
    };
    $("forgetToken").onclick=()=>{
        if(cache?.pending && !confirm("미동기화 변경이 있습니다. JSON으로 백업하지 않았다면 변경 사항이 사라집니다. 계속할까요?"))return;
        if(!confirm("토큰과 이 브라우저의 북마크 캐시를 삭제할까요? GitHub 데이터는 유지됩니다."))return;
        clearTimeout(retryTimer);token="";localStorage.removeItem(KEY+":token");sessionStorage.removeItem(KEY+":token");localStorage.removeItem(KEY+":cache");cache=null;missing=false;render();status("로그아웃되었습니다.");
    };
    $("syncButton").onclick=()=>sync(true);
    $("importButton").onclick=()=>$("importFile").click();
    $("importFile").onchange=async e=>{
        try{const file=e.target.files[0];if(file)await init(normalize(JSON.parse(await file.text())));}
        catch(error){alert(error.message);}finally{e.target.value="";}
    };
    $("emptyButton").onclick=()=>{if(confirm("기존 북마크 없이 새 빈 목록을 만들까요?"))init([]);};
    $("exportButton").onclick=()=>{
        if(!cache)return;const blob=new Blob([JSON.stringify({categories:cache.categories},null,2)],{type:"application/json"});const url=URL.createObjectURL(blob);
        const a=document.createElement("a");a.href=url;a.download="bookmarks.json";a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    };
    $("discardButton").onclick=()=>{
        if(!confirm("미동기화 변경을 취소하고 GitHub 데이터를 다시 불러올까요? 먼저 JSON 내보내기로 백업할 수 있습니다."))return;
        locked(async()=>{
            const result=await request("GET");
            writeCache({categories:normalize(decode(result.content)),sha:result.sha,checkedAt:Date.now(),pending:false,conflict:false});render();status("GitHub 데이터로 복원했습니다.");
        }).catch(e=>status(e.message,true));
    };
    document.addEventListener("click",()=>document.querySelectorAll(".dropdown.active").forEach(d=>d.classList.remove("active")));
    window.addEventListener("online",()=>sync(true));
    window.addEventListener("storage",event=>{
        if(event.key===KEY+":cache"&&!busy){cache=readCache();render();status(cache?.pending?"다른 탭에서 변경됨 · 동기화 대기":"다른 탭에서 데이터 갱신됨");}
    });
    document.addEventListener("visibilitychange",()=>{if(!document.hidden)sync(false);});
    render();sync(false);
});
