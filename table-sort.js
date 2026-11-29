// Sorting for the maps pages' tables marked data-sortable (map-pages.js): each heading with data-sort ("num" or "text")
// becomes a button. The first click sorts text A to Z and numbers highest first (data-sort-asc: lowest first), the next
// reverses. A cell's data-v is its value (its text when absent); empty values go last either way, and ties keep the
// page's own order. Its own file because the site's Content-Security-Policy allows no inline script.
(function () {
    var collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
    Array.prototype.forEach.call(document.querySelectorAll('table[data-sortable]'), function (table) {
        var body = table.tBodies[0], head = table.tHead && table.tHead.rows[0];
        if (!body || !head) return;
        var rows = Array.prototype.slice.call(body.rows), heads = Array.prototype.slice.call(head.cells);
        heads.forEach(function (th, col) {
            var type = th.getAttribute('data-sort');
            if (!type) return;
            var button = document.createElement('button');
            button.type = 'button';
            button.className = 'seo-sort';
            while (th.firstChild) button.appendChild(th.firstChild);
            th.appendChild(button);
            button.addEventListener('click', function () {
                var now = th.getAttribute('aria-sort');
                var dir = now === 'descending' ? 'ascending' : now === 'ascending' ? 'descending'
                    : type === 'text' || th.hasAttribute('data-sort-asc') ? 'ascending' : 'descending';
                heads.forEach(function (h) { h.removeAttribute('aria-sort'); });
                th.setAttribute('aria-sort', dir);
                var sign = dir === 'ascending' ? 1 : -1;
                var keyed = rows.map(function (row, i) {
                    var cell = row.cells[col], v = cell ? cell.getAttribute('data-v') : '';
                    if (v === null) v = cell.textContent.trim();
                    var k = type === 'text' ? (v || null) : (v === '' ? null : Number(v));
                    return { row: row, k: k === null || (type !== 'text' && !isFinite(k)) ? null : k, i: i };
                });
                keyed.sort(function (a, b) {
                    if (a.k === null || b.k === null) return a.k === b.k ? a.i - b.i : a.k === null ? 1 : -1;
                    var c = type === 'text' ? collator.compare(a.k, b.k) : a.k - b.k;
                    return c ? c * sign : a.i - b.i;
                });
                var frag = document.createDocumentFragment();
                keyed.forEach(function (x) { frag.appendChild(x.row); });
                body.appendChild(frag);
            });
        });
    });
})();
