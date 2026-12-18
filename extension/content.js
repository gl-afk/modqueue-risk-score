const getBgColor = (val, th) => {
    return val >= th ? '#e74c3c' : '#2ecc71';
};

function drawQueueStripe(pid, score) {
    var link = document.querySelector('a[data-ks-id="' + pid + '"]');
    if (!link) return;

    var row = link.closest('mod-queue-list-item') || link.parentElement;
    if (!row || row.querySelector('.queue-risk-bar')) return;

    chrome.storage.local.get('threshold', function(res) {
        var t = (res.threshold !== undefined ? res.threshold : 40) / 100;

        row.style.position = 'relative';
        var bar = document.createElement('div');
        bar.className = 'queue-risk-bar';
        bar.dataset.score = score;
        bar.style.cssText = 'position:absolute;left:0;top:0;bottom:0;width:4px;z-index:9999;background-color:' + getBgColor(score, t);
        row.appendChild(bar);
    });
}

const stickBadge = function(val, anchor) {
    if (anchor.parentNode.querySelector('.trust-score-badge')) return;

    chrome.storage.local.get('threshold', (data) => {
        var thr = (data.threshold !== undefined ? data.threshold : 40) / 100;

        var el = document.createElement('div');
        el.className = 'trust-score-badge';

        var pct = Math.round(val * 100);
        var bg = getBgColor(val, thr);
        var fg = 'white';

        el.style.cssText = `background-color:${bg};color:${fg};padding:4px 8px;border-radius:12px;font-weight:bold;margin-left:12px;font-size:12px;display:inline-flex;align-items:center;box-shadow:0 2px 4px rgba(0,0,0,0.2);z-index:9999;`;
        el.innerText = 'Risk: ' + pct + '%';

        if (anchor.parentNode)
            anchor.parentNode.insertBefore(el, anchor.nextSibling);
    });
};

// iterates over all visible mod queue items and sends each to the server asynchronously.
// requests are staggered by 200ms per item to avoid overwhelming the local FastAPI server.
function analyseQueue() {
    if (!checkModUrl()) return;

    var items = document.querySelectorAll('mod-queue-list-item');
    if (!items.length) return;

    items.forEach(function(item, idx) {
        if (item.dataset.queueAnalysed === 'true') return;

        var pNode = item.querySelector('shreddit-post');

        // title: try shreddit-post attribute first, then the truncate element,
        // then fall back to the visible link element
        var title = '';
        if (pNode) title = pNode.getAttribute('post-title') || '';
        if (!title) {
            var truncateEl = item.querySelector('modqueue-smart-truncate-text');
            if (truncateEl) title = truncateEl.getAttribute('text') || '';
        }
        if (!title) {
            var titleEl = item.querySelector('[id^="post-title-"], [slot="title"]');
            title = titleEl ? titleEl.textContent.trim() : '';
        }

        // author: try shreddit-post attribute first, then the user profile link
        var author = '';
        if (pNode) author = pNode.getAttribute('author') || '';
        if (!author || author === 'Unknown') {
            var authorEl = item.querySelector('a[href*="/user/"]');
            author = authorEl ? authorEl.textContent.trim() : 'Unknown';
        }

        // body text is fully available in the DOM even when visually truncated by CSS
        var rtjson = item.querySelector('[id$="-post-rtjson-content"], [slot="text-body"]');
        var body = rtjson ? (rtjson.innerText || rtjson.textContent).trim() : '';

        var tsEl = item.querySelector('faceplate-timeago');
        var ts = tsEl ? (tsEl.getAttribute('ts') || '') : '';

        var pidEl = item.querySelector('a[data-ks-id]');
        var pid = pidEl ? pidEl.getAttribute('data-ks-id') : (pNode ? pNode.getAttribute('id') : null);

        if (!title || author === 'Unknown' || !ts || ts.length < 10) return;

        // mark as analysed before the async call to prevent duplicate requests
        item.dataset.queueAnalysed = 'true';

        function applyScore(s) {
            if (pid) drawQueueStripe(pid, s);
            var targetIcon = item.querySelector('svg[icon-name="checkmark"], svg[icon-name="clear"], svg[icon-name="spam"]');
            var anchorBtn = targetIcon ? targetIcon.closest('button, shreddit-button, mod-action-button') : null;
            if (anchorBtn) stickBadge(s, anchorBtn);
        }

        var contentHash = hash(title + author + body);
        var cacheKey = 'cache_' + pid;
        var hashKeyList = 'hash_list_' + pid; // this is the hash for the post in the mod queue list

        chrome.storage.local.get([cacheKey, hashKeyList, 'postdata_' + pid], function(res) {
            var storedHash = res[hashKeyList];

            // if theres a score in cache but the hash is not the same or its not there, invalidate it
            if (res[cacheKey] !== undefined && storedHash !== undefined && storedHash !== contentHash) {
                console.log('[cache] changes detected, invalidating cache');
                chrome.storage.local.remove([cacheKey, hashKeyList, 'hash_panel_' + pid, 'postdata_' + pid]);
                res[cacheKey] = undefined;
            }

            if (pid && res[cacheKey] !== undefined) {
                applyScore(res[cacheKey]);
                return;
            }

            setTimeout(function() {
                if (!window.chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;

                chrome.runtime.sendMessage(
                    { action: 'SEND_TO_PYTHON', payload: { title: title, author: author, body: body, timestamp: ts } },
                    function(res) {
                        if (!res || !res.success) return;
                        var s = res.data.spam_score;

                        if (pid) {
                            var entry = {};
                            entry[cacheKey] = s;
                            entry[hashKeyList] = contentHash;
                            chrome.storage.local.set(entry);

                            var postEntry = {};
                            postEntry['postdata_' + pid] = { title: title, author: author, body: body, timestamp: ts };
                            chrome.storage.local.set(postEntry);
                        }

                        applyScore(s);
                    }
                );
            }, idx * 200);
        });
    });
}

function parsePostStuff(container) {
    if (container.dataset.analysed === 'true') return;

    var pNode = container.tagName.toLowerCase() === 'shreddit-post'
        ? container : container.querySelector('shreddit-post');

    var pTitle = '', pAuth = 'Unknown', pBody = '';

    try {
        if (pNode) {
            pTitle = pNode.getAttribute('post-title') || '';
            pAuth  = pNode.getAttribute('author') || 'Unknown';
        }

        // fallback in case attributes aren't set yet
        if (!pTitle) {
            var tEl = container.querySelector('[id^="post-title-"], [slot="title"], a[data-testid="post-title"]');
            if (tEl) pTitle = tEl.textContent.trim();
        }
        if (pAuth === 'Unknown') {
            var aEl = container.querySelector('[noun="user_profile"]');
            if (aEl) {
                var m = aEl.textContent.match(/u\/([A-Za-z0-9_-]+)/);
                if (m) pAuth = m[1];
            }
        }

        var bEl = container.querySelector('[id$="-post-rtjson-content"]') ||
          container.querySelector('[slot="text-body"]');
        if (bEl) pBody = (bEl.innerText || bEl.textContent || '').trim();

    } catch(e) {
        console.error('DOM read failed', e);
        return;
    }

    if (!pTitle || pAuth === 'Unknown') return;

    container.dataset.analysed = 'true';
    var ts = (pNode || container).getAttribute('created-timestamp') || '';

    var rmSvg = container.querySelector('svg[icon-name="close"]');
    var btnRm = rmSvg ? rmSvg.closest('button') : null;

    var pid = pNode ? pNode.getAttribute('id') : null;
    var contentHash = hash(pTitle + pAuth + pBody);
    var cacheKey = 'cache_' + pid;
    var hashKeyPanel = 'hash_panel_' + pid; // this is the hash for the post in the opened panel

    function applyScore(s) {
        var anchor = btnRm || pNode || container;
        if (anchor) stickBadge(s, anchor);
        if (pid) drawQueueStripe(pid, s);
    }

    chrome.storage.local.get(pid ? [cacheKey, hashKeyPanel] : [], function(cached) {
        var storedHash = cached[hashKeyPanel];

        if (cached[cacheKey] !== undefined && storedHash !== undefined && storedHash !== contentHash) {
            console.log('[cache] changes detected, invalidating cache');
            chrome.storage.local.remove([cacheKey, hashKeyPanel, 'hash_list_' + pid, 'postdata_' + pid]);
            cached[cacheKey] = undefined;
        }

        if (pid && cached[cacheKey] !== undefined) {
            applyScore(cached[cacheKey]);
            return;
        }

        if (!window.chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;

        chrome.runtime.sendMessage(
            { action: 'SEND_TO_PYTHON', payload: { title: pTitle, author: pAuth, body: pBody, timestamp: ts } },
            function(res) {
                if (!res || !res.success) return;
                var s = res.data.spam_score;

                if (pid) {
                    var entry = {};
                    entry[cacheKey] = s;
                    entry[hashKeyPanel] = contentHash;
                    chrome.storage.local.set(entry);

                    var postEntry = {};
                    postEntry['postdata_' + pid] = { title: pTitle, author: pAuth, body: pBody, timestamp: ts };
                    chrome.storage.local.set(postEntry);
                }

                applyScore(s);
            }
        );
    });
}

const checkModUrl = () => {
    var loc = window.location.href;
    return loc.includes('/mod/queue') || (loc.includes('/mod/') && loc.includes('queue'));
};

var dTimer = null;

var lastCacheCheck = 0;
// checks if the model has been updated since last cache write
// if so, clears all cached scores so new predictions are fetched
function invCache() {
    var now = Date.now();
    if (now - lastCacheCheck < 5000) return;
    lastCacheCheck = now;

    if (!window.chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;

    chrome.runtime.sendMessage({ action: "CHECK_VERSION" }, function(res) {
        if (!res || !res.success) return;

        var serverVer = res.version;

        chrome.storage.local.get('model_version', function(stored) {
            var knownVer = stored.model_version || 0;

            if (serverVer !== knownVer) {
                console.log('[cache] model updated (v' + knownVer + ' -> v' + serverVer + '), clearing cache');

                chrome.storage.local.get(null, function(allItems) {
                    var keysToRemove = Object.keys(allItems).filter(function(k) {
                        return k.startsWith('cache_') || k.startsWith('postdata_') || k.startsWith('hash_');
                    });
                    if (keysToRemove.length) {
                        chrome.storage.local.remove(keysToRemove, function() {
                            console.log('[cache] removed ' + keysToRemove.length + ' entries in cache');
                        });
                    }

                    chrome.storage.local.set({model_version: serverVer});
                });
            }
        });
    });
}

function analyse() {
    if (!checkModUrl()) return;
    clearTimeout(dTimer);

    // check for model updates before processing the queue
    invCache();

    dTimer = setTimeout(function() {
        analyseQueue();

        var post = document.querySelector('aside shreddit-post') || document.querySelector('mod-queue-app shreddit-post');
        if (post && post.dataset.analysed !== 'true' && post.getAttribute('post-title') && post.getAttribute('author')) {
            parsePostStuff(post);
        }
    }, 400);
}

// for detecting post editing
function hash(str) {
    var hash = 0;
    for (var i = 0; i < str.length; i++) {
        hash = ((hash << 5) - hash) + str.charCodeAt(i);
        hash |= 0;
    }
    return hash.toString();
}

// triggers when new items appear in the DOM
var panelObserver = new MutationObserver(function(mutations) {
    if (!checkModUrl()) return;

    var shouldTrigger = false;
    for (var i = 0; i < mutations.length; i++) {
        var added = mutations[i].addedNodes;
        for (var j = 0; j < added.length; j++) {
            var node = added[j];
            if (node.nodeType === 1) {
                var tag = node.tagName.toLowerCase();
                if (tag === 'shreddit-post' || tag === 'mod-queue-list-item' || node.querySelector('shreddit-post, mod-queue-list-item')) {
                    shouldTrigger = true;
                    break;
                }
            }
        }
        if (shouldTrigger) break;
    }

    if (shouldTrigger) analyse();
});
panelObserver.observe(document.body, { childList: true, subtree: true });

document.addEventListener('click', function(e) {
    if (!checkModUrl()) return;

    var path = e.composedPath();

    var modActionBtn = null;
    var shredditPost = null;

    for (var i = 0; i < path.length; i++) {
        var el = path[i];
        if (!el.tagName) continue;
        var tag = el.tagName.toLowerCase();
        if (tag === 'mod-action-button' && !modActionBtn) modActionBtn = el;
        if (tag === 'shreddit-post' && !shredditPost) shredditPost = el;
    }

    if (modActionBtn) {
        var actionText = modActionBtn.textContent.trim().toLowerCase();
        var isApprove = actionText === 'approve' || !!modActionBtn.querySelector('svg[icon-name="checkmark"]');
        var isRemove = actionText === 'remove' || !!modActionBtn.querySelector('svg[icon-name="close"]');

        if (isApprove || isRemove) {
            var action = isApprove ? 'approve' : 'remove';
            var pid = null;

            if (shredditPost) pid = shredditPost.getAttribute('id');

            if (!pid) {
                for (var k = 0; k < path.length; k++) {
                    if ((path[k].tagName || '').toLowerCase() === 'mod-queue-list-item') {
                        var pidLink = path[k].querySelector('a[data-ks-id]');
                        if (pidLink) pid = pidLink.getAttribute('data-ks-id');
                        break;
                    }
                }
            }

            if (pid) {
                // extract mod username from the logged-in user state
                var modId = 'Unknown';
                var toastEl = document.querySelector('after-login-toast-dispatcher');

                if (toastEl && toastEl.getAttribute('username')) {
                    modId = toastEl.getAttribute('username');
                }

                chrome.storage.local.get(['cache_' + pid, 'postdata_' + pid], function(res) {
                    var cachedScore = res['cache_' + pid];
                    var postData = res['postdata_' + pid] || {};

                    if (!window.chrome || !chrome.runtime || !chrome.runtime.sendMessage) return;
                    chrome.runtime.sendMessage({
                        action: 'MOD_DECISION',
                        payload: {
                            post_id: pid,
                            decision: action,
                            spam_score: cachedScore !== undefined ? cachedScore : null,
                            mod_id: modId,
                            timestamp_modaction: new Date().toISOString(),
                            title: postData.title || '',
                            author: postData.author || '',
                            body: postData.body || '',
                            timestamp_post: postData.timestamp || ''
                        }
                    });
                });
            }
        }
    }

    // reset panel post and reanalyse when clicking a list item
    for (var j = 0; j < path.length; j++) {
        if ((path[j].tagName || '').toLowerCase() === 'mod-queue-list-item') {
            var prev = document.querySelector('aside shreddit-post');
            if (prev) prev.dataset.analysed = '';
            analyse();
            break;
        }
    }
}, true);

var prevUrl = window.location.href;
new MutationObserver(function() {
    if (window.location.href !== prevUrl) {
        prevUrl = window.location.href;
        analyse();
    }
}).observe(document.querySelector('title') || document.head, {
    childList: true, subtree: true, characterData: true
});

// update badge and stripe colors live when the slider changes
chrome.storage.onChanged.addListener(function(changes, area) {
    if (area !== 'local' || !changes.threshold) return;

    var newT = changes.threshold.newValue / 100;

    document.querySelectorAll('.trust-score-badge').forEach(function(b) {
        var v = parseInt(b.innerText.replace(/[^0-9]/g, '')) / 100;
        b.style.backgroundColor = getBgColor(v, newT);
        b.style.color = 'white';
    });

    document.querySelectorAll('.queue-risk-bar').forEach(function(bar) {
        var s = parseFloat(bar.dataset.score);
        if (!isNaN(s)) bar.style.backgroundColor = getBgColor(s, newT);
    });
});

analyse();