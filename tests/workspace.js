// PsiDE runs this entry in an opaque, offline browser frame. All imports
// refer to the open checkout. No account, deploy, npm package or node needed.
import * as model from '../site/model.js';
import * as view from '../site/views.js';
import { renderArticle, mountEditor, renderDiff } from '../site/writing.js';

const suites = new Map();
let assertions = 0;
function suite(name) {
    const cases = [];
    suites.set(name, cases);
    return (label, run) => cases.push({name:label, run});
}
function equal(actual, expected) {
    assertions++;
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        throw Error('Expected ' + JSON.stringify(expected) + ', saw ' + JSON.stringify(actual));
    }
}
function ok(value, detail) {
    assertions++;
    if (!value) throw Error(detail || 'Expected a truthy result');
}
function html(source) {
    const template = document.createElement('template');
    template.innerHTML = source;
    return template.content;
}
async function runTests() {
    const started = performance.now();
    const {__psideFilter:filter, __psideDiscover:discover} = globalThis;
    const report = {suites:[],passed:0, failed:0, errors:[]};
    for (const [name, cases] of suites) {
        const before = performance.now(), checks = [];
        for (const item of cases) {
            if (filter && !filter.some(([s,c]) => s === name && c === item.name)) continue;
            const check = {name:item.name};
            checks.push(check);
            if (discover) continue;
            const at = performance.now(), count = assertions;
            try {
                await item.run();
                if (count === assertions) throw Error('Case made no assertion');
                report.passed++;
            } catch (error) {
                check.error = String(error);
                report.failed++;
                report.errors.push(name + ' — ' + item.name + ' — ' + check.error);
            } finally {
                check.ms = performance.now() - at;
                document.body.replaceChildren();
            }
        }
        if (checks.length) report.suites.push({name,checks,ms:performance.now()-before});
    }
    globalThis.__psideTests = {...report,assertions,ms:performance.now()-started,status:report.failed?'failed':'passed'};
}

const navigation = suite('Navigation and links');
navigation('History links round-trip', () => {
    equal(model.parseRoute(model.path(2,4,'history')),{spaceId:2,pageId:4,view:'history'});
});

function fixture(role = 'reader') {
    const page = {spaceId:2,id:4,title:'Overview',aliases:['Guide'],tags:['Teams'],
        links:[],parentId:0,updatedAt:12,updatedBy:'casey',revision:3,bytes:900,storedBytes:140};
    return {
        user:role === 'none' ? '' : 'sam',
        route:{spaceId:2,pageId:4,view:'read'},
        space:{id:2,name:'Studio',role},
        stars:new Set(),folded:new Set(),
        members:[{account:'ren',role:'owner'},{account:'ellie',role:'admin'},{account:'sam',role:'reader'}],
        pages:[page,
            {...page,id:7,parentId:4,title:'Work',aliases:[],links:['Guide']},
            {...page,id:9,parentId:7,title:'Log',aliases:[],links:['Overview']},
            {...page,id:10,title:'Draft',aliases:[],links:[]}],
        detail:{page,comments:[{id:1,author:'ren',body:'Hello'},{id:2,author:'sam',body:'Thanks'}]}
    };
}

navigation('Out-of-range space IDs return to the library', () => {
    for (const invalid of ['0','-1','4294967296','1.2','undefined']) {
        equal(model.parseRoute('#s/'+invalid),{view:'spaces'});
    }
});
navigation('Inbox and discussion routes survive page reload', () => {
    equal(model.parseRoute('#inbox'),{view:'inbox'});
    equal(model.parseRoute('#s/2/p/4/discussion'),{spaceId:2,pageId:4,view:'discussion'});
});
navigation('A renamed page resolves by its previous title', () => {
    equal(model.findTitle(fixture().pages,'  GUIDE  ').id,4);
});
navigation('Backlinks include both current names and aliases, excluding self', () => {
    const {pages} = fixture();
    pages[0].links = ['Overview'];
    equal(model.backlinks(pages,pages[0]).map(p=>p.id),[7,9]);
});
navigation('Breadcrumbs run root first', () => {
    const {pages} = fixture();
    equal(model.ancestors(pages,pages[2]).map(p=>p.id),[4,7]);
});
navigation('Malformed ancestry stops at the first loop', () => {
    const {pages} = fixture();
    pages[0].parentId = 7;
    equal(model.ancestors(pages,pages[0]).map(p=>p.id),[7]);
});
navigation('A page cannot move into its descendants', () => {
    equal(model.parentOptions(fixture().pages,4).map(p=>p.id),[10]);
});
navigation('A collapsed branch hides only descendants', () => {
    const state = fixture();
    state.folded.add(4);
    const tree = html(view.tree(state));
    equal(tree.querySelectorAll('a').length,2);
    equal(tree.querySelector('[data-do=fold]').getAttribute('aria-expanded'),'false');
});
navigation('Recent and alphabetical views do not reorder source rows', () => {
    const {pages} = fixture();
    equal(model.recent(pages).map(p=>p.id),[10,9,7,4]);
    equal(model.alphabetical(pages).map(p=>p.id),[10,9,4,7]);
    equal(pages.map(p=>p.id),[4,7,9,10]);
});

const access = suite('Permissions and notifications');
for (const [role,write,admin] of [
    ['owner',true,true],['admin',true,true],['editor',true,false],['reader',false,false],['none',false,false]
]) {
    access(role + ' permissions on normal, protected and trashed pages', () => {
        const state = fixture(role);
        const editVisible = () => !!html(view.top(state)).querySelector('[data-do=edit]');
        equal(model.admin(state.space),admin);
        equal(editVisible(),write);
        state.detail.page.protected = true;
        equal(editVisible(),admin);
        state.detail.page.deleted = true;
        equal(editVisible(),false);
        equal(model.editor(state.space,state.detail.page),false);
    });
}
access('Only owners can assign administrators', () => {
    for (const role of ['owner','admin']) {
        const form = html(view.settings(fixture(role)));
        equal(!!form.querySelector('#memberForm option[value=admin]'),role==='owner');
        equal(!!form.querySelector('[data-account=ellie] select'),role==='owner');
        equal(!!form.querySelector('[data-account=ren] select'),false);
    }
});
access('A guest can read comments without joining the thread', () => {
    const panel = html(view.commentsView(fixture('none')));
    equal(panel.querySelectorAll('.comment').length,2);
    equal(panel.querySelector('form'),null);
    equal(panel.querySelector('[data-do=removeComment]'),null);
});
access('Authors can remove their own comments and admins can moderate all', () => {
    for (const role of ['reader','admin']) {
        const panel = html(view.commentsView(fixture(role)));
        const ids = [...panel.querySelectorAll('[data-do=removeComment]')].map(x=>x.dataset.id);
        equal(ids,role==='reader'?['2']:['1','2']);
    }
});
access('Star and watch toggles expose independent states', () => {
    const state = fixture();
    state.stars.add(4);
    state.detail.watching = false;
    const top = html(view.top(state));
    equal(top.querySelector('[data-do=star]').getAttribute('aria-pressed'),'true');
    equal(top.querySelector('[data-do=watch]').getAttribute('aria-pressed'),'false');
});
access('Only unread inbox entries offer a mark-read action', () => {
    const state = fixture();
    const notification = {id:33,title:'Overview',actor:'casey',kind:'edited',read:false};
    state.notices = [notification,{...notification,id:34,read:true}];
    state.unread = 1;
    const inbox = html(view.eventsView(state));
    equal(inbox.querySelectorAll('[data-do=mark]').length,1);
    equal(inbox.querySelector('[data-do=mark]').dataset.id,'33');
    ok(inbox.querySelector('[data-do=markAll]'));
});

const validation = suite('Drafts and storage limits');
const validate = data => model.validate({pageId:4,title:'Overview',body:'OK',tags:[],summary:'',...data},fixture().pages);
validation('Titles cannot steal redirects or collide with siblings', () => {
    equal(validate({title:'Guide'}),'');
    ok(validate({pageId:0,title:'Guide'}));
    ok(validate({title:'work'}));
});
validation('Reserved link delimiters are refused in titles', () => {
    for (const char of '#[]|') ok(validate({title:'A'+char+'B'}));
});
validation('Title length is measured in UTF-8 bytes', () => {
    equal(validate({title:'é'.repeat(70)}),'');
    ok(validate({title:'é'.repeat(71)}));
});
validation('Body accepts exactly 48 KiB and rejects one byte more', () => {
    const max = '🦊'.repeat(12288);
    equal(model.bytes(max),49152);
    equal(validate({body:max}),'');
    ok(validate({body:max+'x'}));
    ok(validate({body:' \n '}));
});
validation('Edit summaries and tag counts are capped', () => {
    ok(validate({summary:'é'.repeat(121)}));
    ok(validate({tags:['x'.repeat(37)]}));
    ok(validate({tags:Array.from({length:13},(_,i)=>'tag'+i)}));
});
validation('Tag input trims, deduplicates and preserves order', () => {
    equal(model.tagsOf(' Team , Work, Team, , Planning '),['Team','Work','Planning']);
});
validation('Draft storage failure is reported to the editor', () => {
    const area = model.storage('missing_test_storage');
    equal(area.set('page',{}),false);
    equal(area.get('page','fallback'),'fallback');
});

const markdown = suite('Markdown and safe rendering');
function article(text) {
    const box = document.createElement('div');
    const headings = renderArticle(box,text,fixture().pages);
    return {box,headings};
}
markdown('Heading labels preserve emphasis text and have unique destinations', () => {
    const {box,headings} = article('## A **goal**\n\n## A goal\n\n#### Internal');
    equal(headings.map(h=>h.text),['A goal','A goal','Internal']);
    equal(new Set(headings.map(h=>h.id)).size,3);
    const toc = html(view.toc(headings));
    equal(toc.querySelectorAll('button').length,2);
    for (const link of toc.querySelectorAll('button')) ok(box.querySelector('#'+link.dataset.id));
});
markdown('Wiki links recognize aliases, custom labels and missing pages', () => {
    const {box} = article('[[Guide|Handbook]] and [[Not here]]');
    equal(box.querySelector('.wk-wiki').textContent,'Handbook');
    equal(box.querySelector('.wk-wiki').dataset.linkTitle,'Guide');
    equal(box.querySelector('.wk-missing').dataset.linkTitle,'Not here');
});
markdown('Code spans, escaped text and fences never create wiki links', () => {
    const {box} = article('`[[Guide]]` and \\[[Overview]]\n\n```js\n"[[Work]]"\n```');
    equal(box.querySelectorAll('a').length,0);
    equal(box.querySelector('pre code').textContent,'"[[Work]]"');
});
markdown('Guide template produces headings, tasks, table and numbered steps', () => {
    const {box,headings} = article(model.templates.guide.body);
    equal(headings.length,5);
    equal(box.querySelectorAll('input[type=checkbox]:disabled').length,2);
    equal(box.querySelectorAll('ol li').length,2);
    equal(box.querySelectorAll('table').length,1);
});
markdown('HTML in the document stays literal', () => {
    const {box} = article('<img src=x>\n\n<script>bad()</script>\n\n<iframe></iframe>');
    equal(box.querySelectorAll('img,script,iframe').length,0);
    ok(box.textContent.includes('<img src=x>'));
});
markdown('External destinations cannot run script or open local files', () => {
    const {box} = article('[a](javascript:foo) [b](file:///tmp) [c](//example.org) [d](https://example.org)');
    equal(box.querySelectorAll('a').length,1);
    const url = box.querySelector('a');
    equal(url.href,'https://example.org/');
    ok(url.relList.contains('noreferrer'));
});
markdown('Images request a local attachment or require an explicit external click', () => {
    const {box} = article('![Plan](file:75) ![Map](https://example.org/map.png)');
    equal(box.querySelectorAll('img').length,0);
    equal(box.querySelector('[data-attachment]').dataset.attachment,'75');
    equal(box.querySelector('a').textContent,'Map');
});
markdown('Titles and tags remain text in page rows and attributes', () => {
    const page = fixture().pages[0];
    page.title = '<img src="x">';
    page.tags = ['a" onclick="bad()'];
    const fragment = html(view.pageRows([page])+view.tagButtons(page));
    equal(fragment.querySelector('strong').textContent,page.title);
    equal(fragment.querySelector('[data-tag]').dataset.tag,page.tags[0]);
    equal(fragment.querySelector('img,[onclick]'),null);
});

const writing = suite('Editor and revisions');
writing('Selection formatting publishes exact Markdown and can be undone', () => {
    const panel = document.body.appendChild(document.createElement('div'));
    const values = [];
    const editor = mountEditor(panel,'Note',[],value=>values.push(value));
    try {
        panel.querySelector('textarea').select();
        panel.querySelector('[data-format=bold]').click();
        equal(editor.getValue(),'**Note**');
        panel.querySelector('[data-format=bold]').click();
        equal(values,['**Note**','Note']);
    } finally { editor.destroy(); }
});
writing('Editor preview uses the reader and preserves the draft', () => {
    const panel = document.body.appendChild(document.createElement('div'));
    const editor = mountEditor(panel,'[[Guide]]',fixture().pages);
    try {
        [...panel.querySelectorAll('.wk-mode')].find(b=>b.textContent==='Preview').click();
        equal(panel.querySelector('.wk-preview .wk-wiki').dataset.linkTitle,'Guide');
        equal(editor.getValue(),'[[Guide]]');
    } finally { editor.destroy(); }
});
writing('Comparison shows line additions and deletions without parsing markup', () => {
    const panel = document.createElement('div');
    renderDiff(panel,'First\nOld','First\n<script>');
    equal(panel.querySelectorAll('.wk-same').length,1);
    equal(panel.querySelector('.wk-out .wk-line-text').textContent,'Old');
    equal(panel.querySelector('.wk-in .wk-line-text').textContent,'<script>');
    equal(panel.querySelector('script'),null);
});
writing('Long unchanged sections expand without losing context', () => {
    const panel = document.createElement('div');
    const stable = '\nUnchanged'.repeat(20);
    renderDiff(panel,'Old'+stable,'New'+stable);
    equal(panel.querySelectorAll('.wk-same').length,6);
    panel.querySelector('.wk-expand').click();
    equal(panel.querySelectorAll('.wk-same').length,20);
});
writing('History distinguishes current version and exposes size savings', () => {
    const state = fixture();
    state.history = [state.detail.page,{...state.detail.page,revision:2}];
    const history = html(view.historyView(state));
    equal(history.querySelectorAll('.version .badge').length,1);
    equal(history.querySelectorAll('[data-do=compare]').length,2);
    ok(history.textContent.includes('140 stored'));
});

const live = suite('Live query lifecycle');
live('A late reply cannot replace a new selection', () => {
    const sends = [], data = [], stopped = [];
    const queries = model.subscriptions((req,reply)=>{sends.push(reply);return ()=>stopped.push(req);});
    queries.listen('route.page',1,v=>data.push(v),()=>{});
    queries.listen('route.page',2,v=>data.push(v),()=>{});
    sends[1]('current');
    sends[0]('obsolete');
    equal(data,['current']);
    equal(stopped,[1]);
});
live('Dropping a route preserves the account inbox', () => {
    const stopped = [];
    const queries = model.subscriptions(name=>()=>stopped.push(name));
    for (const name of ['global.inbox','route.space','route.page']) queries.listen(name,name,()=>{},()=>{});
    queries.drop('route');
    equal(stopped,['route.space','route.page']);
    queries.drop();
    equal(stopped,['route.space','route.page','global.inbox']);
});
live('Synchronous one-shot replies release their handles', async () => {
    let stopped = 0;
    const queries = model.subscriptions((q,answer)=>{answer({id:q});return ()=>stopped++;});
    equal(await queries.once(71),{id:71});
    equal(stopped,1);
});
live('Revoked access is delivered as an error and stops the one-shot', async () => {
    let stopped = 0;
    const queries = model.subscriptions((q,reply)=>{queueMicrotask(()=>reply({error:'Space unavailable'}));return ()=>stopped++;});
    const result = await queries.once('page').then(()=>'',e=>e.message);
    equal(result,'Space unavailable');
    equal(stopped,1);
});

const review = suite('Civility and Veil');
review('Only public article and discussion views have report links', () => {
    const s = fixture();
    s.space.public=true;
    const page = html(view.article(s));
    equal(page.querySelector('#article').dataset.civLink, '/#s/2/p/4');
    equal(page.querySelector('h1').dataset.civLink, '/#s/2/p/4');
    const comment = html(view.commentsView(s)).querySelector('[data-civility=comment]');
    equal(comment.dataset.civAuthor, 'ren');
    equal(comment.dataset.civLink, '/#s/2/p/4/discussion/1');
    equal(comment.dataset.civItem, '2/4/1');
    for (const [open,deleted] of [[false,false],[true,true]]) {
        s.space.public=open;
        s.detail.page.deleted=deleted;
        equal(html(view.article(s)).querySelectorAll('[data-civ-link]').length,0);
        equal(html(view.commentsView(s)).querySelectorAll('[data-civ-link]').length,0);
    }
});
review('An edit cannot attribute a shared article to a single author', () => {
    const s=fixture();
    s.detail.page.createdBy='ren';
    equal(html(view.article(s)).querySelector('#article').dataset.civAuthor,'');
    s.detail.page.revision=1;
    equal(html(view.article(s)).querySelector('#article').dataset.civAuthor,'ren');
});
review('Titles, search summaries, history and outlines also go through reader filters', () => {
    const s=fixture();
    s.detail.page.summary='Summary';
    s.history=[s.detail.page];
    for (const [markup, expected] of [
        [view.pageRows(s.pages),'Summary'], [view.tree(s),'Overview'],
        [view.toc([{id:'h1',level:1,text:'Overview'}]),'Overview'],
        [view.historyView(s),'Summary'], [view.top(s),'Overview']
    ]) {
        ok([...html(markup).querySelectorAll('[data-civility]')].some(el=>el.textContent.includes(expected)),expected);
    }
});
review('A comment cannot inject a report target or a Veil exemption', () => {
    const s=fixture();
    s.detail.comments[0].body='<img data-veil-static data-civ-link="/forged">';
    const fragment=html(view.commentsView(s));
    equal(fragment.querySelectorAll('[data-veil-static],[data-civ-link]').length,0);
    equal(fragment.querySelector('[data-civility=comment]').textContent,s.detail.comments[0].body);
});
review('Only trusted app illustrations opt out of image checks', () => {
    const s=fixture();
    s.spaces=[];
    const images = html(view.sidebar(s)+view.spaceList(s)).querySelectorAll('[data-veil-static]');
    equal([...images].map(el=>el.getAttribute('src')), ['icon.svg','library.svg']);
});

await runTests();
