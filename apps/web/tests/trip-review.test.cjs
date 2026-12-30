const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function page(name, functions) {
  const html = fs.readFileSync(path.join(__dirname, '..', name, 'index.html'), 'utf8');
  for (const [, source] of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(source);
  const ctx = {};
  for (const fn of functions) {
    const start = html.indexOf('    function ' + fn + '(');
    assert.notEqual(start, -1);
    const firstLine = html.indexOf('\n', start);
    const end = html.slice(start, firstLine).trimEnd().endsWith('}') ? firstLine : html.indexOf('\n    }', start) + 6;
    vm.runInNewContext(html.slice(start, end), ctx);
  }
  return ctx;
}

test('forecast changes prompt a preview only for unfinished, editable outdoor stops', () => {
  const {rainNotice} = page('itinerary', ['escapeHtml', 'dayDateOnly', 'rainNotice']);
  const date = '2027-03-04';
  const day = {date, places: ['<公园>', '山顶', '历史博物馆', '湖畔'].map((name, i) =>
    ({id:String(i), name, type:'attraction', isCompleted:i===3})), bookings:[{tripPlaceId:'1'}]};
  assert.equal(rainNotice(day, {rainChance:49}, date, true), '');
  const html = rainNotice(day, {rainChance:50}, date, true);
  assert.match(html, /&lt;公园&gt;、山顶（已预订，保留）/);
  assert.match(html, /data-rain="2027-03-04"/);
  assert.doesNotMatch(html, /历史博物馆|湖畔|<公园>/);
  assert.doesNotMatch(rainNotice(day, {condition:'雪'}, date, false), /button/);
  day.bookings.push({tripPlaceId:'0'});
  assert.doesNotMatch(rainNotice(day, {condition:'雷暴'}, date, true), /button/);
  assert.equal(rainNotice(day, {condition:'雨'}, '2027-03-05', true), '');
});

test('review explains actuals, under and over budget, personal share and unconverted amounts', () => {
  const {reviewHtml} = page('expenses', ['escapeHtml', 'reviewHtml']);
  const row = {count:2, team:'15.00', mine:'6.00'};
  const html = reviewHtml({total:{...row,label:'团队',budget:'20.00',delta:'-5.00'},
    categories:[{...row,label:'餐饮',budget:'12.00',delta:'3.00'}],
    unconverted:[{...row,label:'USD'}]}, true);
  for (const label of ['行程结束','节余 ¥5.00','餐饮','超支 ¥3.00','我承担 USD 6.00','未折算']) assert.ok(html.includes(label));
});
