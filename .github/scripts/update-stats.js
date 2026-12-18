const fs = require('fs');

const USERNAME = process.env.STATS_USERNAME || 'byMr712';
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const TZ_OFFSET_HOURS = Number(process.env.STATS_TZ_OFFSET_HOURS ?? 8);
const START_DATE = process.env.STATS_START_DATE || '2023-01-01';
const STATE_FILE = '.stats-state.json';
const USER_AGENT = `${USERNAME}-Profile-Stats`;

if (!TOKEN) {
  console.error('GITHUB_TOKEN (or GH_TOKEN) is required');
  process.exit(1);
}
if (!Number.isFinite(TZ_OFFSET_HOURS)) {
  throw new Error(`Invalid STATS_TZ_OFFSET_HOURS: ${process.env.STATS_TZ_OFFSET_HOURS}`);
}

const TZ_OFFSET_MS = TZ_OFFSET_HOURS * 60 * 60 * 1000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function requestWithRetry(url, options, label) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, options);
      const text = await res.text();
      let json;
      try {
        json = JSON.parse(text);
      } catch (e) {
        throw new Error(`${label}: non-JSON response (HTTP ${res.status}): ${text.slice(0, 300)}`);
      }
      if (!res.ok) {
        const retriable = res.status === 429 || res.status >= 500;
        throw Object.assign(new Error(`${label}: HTTP ${res.status}: ${text.slice(0, 300)}`), { retriable });
      }
      return json;
    } catch (err) {
      lastError = err;
      if (attempt < 3 && (err.retriable || err.code === 'ECONNRESET' || err.name === 'TypeError')) {
        await sleep(attempt * 1500);
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function githubGraphql(query, variables) {
  const json = await requestWithRetry('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT
    },
    body: JSON.stringify({ query, variables })
  }, 'GraphQL');
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    throw new Error(`GraphQL errors: ${json.errors.map(e => e.message).join('; ')}`);
  }
  return json.data;
}

async function githubRest(path, params = {}) {
  const url = new URL(`https://api.github.com${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return requestWithRetry(url, {
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': USER_AGENT
    }
  }, `REST ${path}`);
}

function toLocalDateStr(isoDate) {
  const shifted = new Date(new Date(isoDate).getTime() + TZ_OFFSET_MS);
  return shifted.toISOString().slice(0, 10);
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { forks: {} };
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    if (parsed && parsed.forks && typeof parsed.forks === 'object' && !Array.isArray(parsed.forks)) {
      return { forks: parsed.forks };
    }
  } catch (err) {
    console.warn(`Could not read ${STATE_FILE}, starting fresh: ${err.message}`);
  }
  return { forks: {} };
}

function saveState(forksMap) {
  const sortedForks = {};
  for (const name of Object.keys(forksMap).sort()) {
    const days = forksMap[name] || {};
    const sortedDays = {};
    for (const day of Object.keys(days).sort()) {
      const count = Number(days[day]) || 0;
      if (count > 0) sortedDays[day] = count;
    }
    if (Object.keys(sortedDays).length > 0) sortedForks[name] = sortedDays;
  }
  const nextContent = JSON.stringify({ forks: sortedForks }, null, 2) + '\n';
  const prevContent = fs.existsSync(STATE_FILE) ? fs.readFileSync(STATE_FILE, 'utf8') : null;
  if (nextContent !== prevContent) {
    fs.writeFileSync(STATE_FILE, nextContent, 'utf8');
    console.log(`Updated ${STATE_FILE}`);
  }
  return sortedForks;
}

async function getAllPublicRepos() {
  const all = [];
  let page = 1;
  while (true) {
    const batch = await githubRest(`/users/${USERNAME}/repos`, {
      per_page: 100,
      page,
      type: 'public',
      sort: 'created',
      direction: 'asc'
    });
    if (!Array.isArray(batch)) throw new Error('GitHub API returned unexpected repositories payload');
    all.push(...batch);
    if (batch.length < 100) break;
    page++;
    if (page > 50) throw new Error('Too many repository pages');
  }
  return all;
}

async function fetchForkCommitDays(fullName) {
  const [owner, repo] = fullName.split('/');
  const days = {};
  let page = 1;
  while (true) {
    const batch = await githubRest(`/repos/${owner}/${repo}/commits`, {
      author: USERNAME,
      since: `${START_DATE}T00:00:00Z`,
      per_page: 100,
      page
    });
    if (!Array.isArray(batch)) throw new Error(`Unexpected commits payload for ${fullName}`);
    for (const item of batch) {
      const rawDate = item.commit?.author?.date || item.commit?.committer?.date;
      if (!rawDate) continue;
      const day = toLocalDateStr(rawDate);
      if (day >= START_DATE) days[day] = (days[day] || 0) + 1;
    }
    if (batch.length < 100) break;
    page++;
    if (page > 100) throw new Error(`Too many commit pages for ${fullName}`);
  }
  return days;
}

const WINDOW_QUERY = `
  query($login: String!, $from: DateTime!, $to: DateTime!, $issueCursor: String, $prCursor: String, $reviewCursor: String) {
    user(login: $login) {
      contributionsCollection(from: $from, to: $to) {
        totalCommitContributions
        commitContributionsByRepository(maxRepositories: 100) {
          repository { name }
          contributions(first: 100) {
            pageInfo { hasNextPage }
            nodes {
              occurredAt
              commitCount
            }
          }
        }
        issueContributions(first: 100, after: $issueCursor) {
          pageInfo { hasNextPage endCursor }
          nodes { occurredAt }
        }
        pullRequestContributions(first: 100, after: $prCursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            occurredAt
            pullRequest {
              repository {
                owner { login }
              }
            }
          }
        }
        pullRequestReviewContributions(first: 100, after: $reviewCursor) {
          pageInfo { hasNextPage endCursor }
          nodes { occurredAt }
        }
      }
    }
  }
`;

async function fetchContributionWindow(fromIso, toIso) {
  const result = {
    totalCommitContributions: 0,
    commitsByRepository: [],
    issueNodes: [],
    prNodes: [],
    reviewNodes: []
  };

  let firstCall = true;
  let issueCursor = null;
  let prCursor = null;
  let reviewCursor = null;
  const pending = { issue: true, pr: true, review: true };

  while (pending.issue || pending.pr || pending.review) {
    const requested = { issue: pending.issue, pr: pending.pr, review: pending.review };
    const data = await githubGraphql(WINDOW_QUERY, {
      login: USERNAME,
      from: fromIso,
      to: toIso,
      issueCursor: requested.issue ? issueCursor : null,
      prCursor: requested.pr ? prCursor : null,
      reviewCursor: requested.review ? reviewCursor : null
    });
    const cc = data?.user?.contributionsCollection;
    if (!cc) throw new Error(`No contributionsCollection in response for ${fromIso}..${toIso}`);

    if (firstCall) {
      result.totalCommitContributions += cc.totalCommitContributions || 0;
      result.commitsByRepository.push(...(cc.commitContributionsByRepository || []));
      firstCall = false;
    }

    if (requested.issue) {
      const conn = cc.issueContributions;
      result.issueNodes.push(...(conn?.nodes || []));
      pending.issue = !!conn?.pageInfo?.hasNextPage;
      issueCursor = conn?.pageInfo?.endCursor || null;
    }
    if (requested.pr) {
      const conn = cc.pullRequestContributions;
      result.prNodes.push(...(conn?.nodes || []));
      pending.pr = !!conn?.pageInfo?.hasNextPage;
      prCursor = conn?.pageInfo?.endCursor || null;
    }
    if (requested.review) {
      const conn = cc.pullRequestReviewContributions;
      result.reviewNodes.push(...(conn?.nodes || []));
      pending.review = !!conn?.pageInfo?.hasNextPage;
      reviewCursor = conn?.pageInfo?.endCursor || null;
    }
  }

  return result;
}

async function main() {
  // 1. Базовая информация: звёзды, issues, внешние PR, годы активности, форки
  const [repos, basic] = await Promise.all([
    getAllPublicRepos(),
    githubGraphql(`
      query($login: String!, $externalPrQuery: String!) {
        user(login: $login) {
          issues { totalCount }
          contributionsCollection { contributionYears }
        }
        externalPRs: search(query: $externalPrQuery, type: ISSUE) { issueCount }
      }
    `, {
      login: USERNAME,
      externalPrQuery: `type:pr author:${USERNAME} -user:${USERNAME}`
    })
  ]);

  const totalStars = repos.reduce((sum, repo) => sum + (repo.stargazers_count || 0), 0);
  const totalPRs = basic.externalPRs?.issueCount ?? 0;
  const totalIssues = basic.user?.issues?.totalCount ?? 0;
  const forkRepos = repos.filter(repo => repo.fork && repo.default_branch).map(repo => repo.full_name);

  // 2. Календарь дней от START_DATE до сегодня (в настроенном часовом поясе)
  const nowLocal = new Date(Date.now() + TZ_OFFSET_MS);
  const todayStr = nowLocal.toISOString().slice(0, 10);
  const currentYear = Number(todayStr.slice(0, 4));
  const daysMap = {};
  let cur = new Date(`${START_DATE}T00:00:00Z`);
  const end = new Date(`${todayStr}T00:00:00Z`);
  while (cur <= end) {
    daysMap[cur.toISOString().slice(0, 10)] = 0;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }

  let sortedYears = Array.isArray(basic.user?.contributionsCollection?.contributionYears)
    ? basic.user.contributionsCollection.contributionYears.filter(Number.isFinite).slice().sort((a, b) => a - b)
    : [];
  if (sortedYears.length === 0) {
    for (let year = Number(START_DATE.slice(0, 4)); year <= currentYear; year++) sortedYears.push(year);
  }

  let totalCommits = 0;
  const nowMs = Date.now();

  // 3. Контрибуции по кварталам: так в каждый запрос попадает не больше ~92 дней,
  //    и вложенные коллекции не упираются в лимит first: 100.
  for (const year of sortedYears) {
    for (let quarter = 0; quarter < 4; quarter++) {
      const fromDate = new Date(Date.UTC(year, quarter * 3, 1, 0, 0, 0));
      const quarterEnd = new Date(Date.UTC(year, quarter * 3 + 3, 1, 0, 0, 0) - 1);
      const toMs = Math.min(quarterEnd.getTime(), nowMs);
      if (fromDate.getTime() > toMs) continue;

      const window = await fetchContributionWindow(fromDate.toISOString(), new Date(toMs).toISOString());
      totalCommits += window.totalCommitContributions;

      for (const repo of window.commitsByRepository) {
        for (const node of repo.contributions?.nodes || []) {
          if (repo.contributions?.pageInfo?.hasNextPage) {
            console.warn(`Warning: commit contributions for ${repo.repository?.name} in ${fromDate.toISOString().slice(0, 10)} are truncated at 100 nodes`);
          }
          const day = toLocalDateStr(node.occurredAt);
          if (daysMap[day] !== undefined) daysMap[day] += node.commitCount || 0;
        }
      }
      for (const item of window.issueNodes) {
        if (!item.occurredAt) continue;
        const day = toLocalDateStr(item.occurredAt);
        if (daysMap[day] !== undefined) daysMap[day] += 1;
      }
      for (const item of window.prNodes) {
        const owner = item.pullRequest?.repository?.owner?.login;
        if (owner && owner.toLowerCase() === USERNAME.toLowerCase()) continue; // только внешние PR
        if (!item.occurredAt) continue;
        const day = toLocalDateStr(item.occurredAt);
        if (daysMap[day] !== undefined) daysMap[day] += 1;
      }
      for (const item of window.reviewNodes) {
        if (!item.occurredAt) continue;
        const day = toLocalDateStr(item.occurredAt);
        if (daysMap[day] !== undefined) daysMap[day] += 1;
      }
    }
  }

  // 4. Коммиты в форках: GitHub не включает их в contributionsCollection.
  //    Храним посуточные данные по каждому форку в .stats-state.json, чтобы
  //    исчезнувший/скрытый форк не обнулял уже учтённые коммиты.
  const prevState = loadState();
  const nextForkState = {};
  const forkErrors = [];
  let fetchedForks = 0;

  for (const fullName of forkRepos) {
    try {
      const freshDays = await fetchForkCommitDays(fullName);
      const prevDays = prevState.forks[fullName] || {};
      const mergedDays = { ...prevDays };
      for (const [day, count] of Object.entries(freshDays)) {
        mergedDays[day] = Math.max(mergedDays[day] || 0, count);
      }
      nextForkState[fullName] = mergedDays;
      fetchedForks++;
    } catch (err) {
      forkErrors.push(`${fullName}: ${err.message}`);
      if (prevState.forks[fullName]) nextForkState[fullName] = prevState.forks[fullName];
    }
  }

  // Сохраняем данные форков, которые больше не видны среди публичных репозиториев
  let archivedForks = 0;
  for (const [fullName, days] of Object.entries(prevState.forks)) {
    if (!nextForkState[fullName]) {
      nextForkState[fullName] = days;
      archivedForks++;
    }
  }

  const savedForks = saveState(nextForkState);

  let forkCommits = 0;
  for (const days of Object.values(savedForks)) {
    for (const [day, count] of Object.entries(days)) {
      forkCommits += count;
      if (daysMap[day] !== undefined) daysMap[day] += count;
    }
  }
  totalCommits += forkCommits;
  console.log(`Fork commits counted: ${forkCommits} in ${Object.keys(savedForks).length} forks with commits (fetched ${fetchedForks}/${forkRepos.length}, archived ${archivedForks})`);

  if (forkErrors.length > 0) {
    throw new Error(`Failed to fetch fork commits:\n${forkErrors.join('\n')}`);
  }

  const allDays = Object.keys(daysMap).sort().map(date => ({
    date,
    contributionCount: daysMap[date]
  }));

  const todayEntry = allDays[allDays.length - 1];
  const commitsToday = todayEntry ? (todayEntry.contributionCount || 0) : 0;
  const commitsWeek = allDays.slice(-7).reduce((sum, d) => sum + (d.contributionCount || 0), 0);
  const commitsMonth = allDays.slice(-30).reduce((sum, d) => sum + (d.contributionCount || 0), 0);

  // 5. Обновляем русскую версию Stats SVG
  if (fs.existsSync('github-stats.svg')) {
    let svgRu = fs.readFileSync('github-stats.svg', 'utf8');
    svgRu = svgRu.replace(/(<text id="stat-stars"[^>]*>)[^<]*(<\/text>)/, `$1${totalStars}$2`);
    svgRu = svgRu.replace(/(<text id="stat-commits-today"[^>]*>)[^<]*(<\/text>)/, `$1${commitsToday}$2`);
    svgRu = svgRu.replace(/(<text id="stat-commits-week"[^>]*>)[^<]*(<\/text>)/, `$1${commitsWeek}$2`);
    svgRu = svgRu.replace(/(<text id="stat-commits-month"[^>]*>)[^<]*(<\/text>)/, `$1${commitsMonth}$2`);
    svgRu = svgRu.replace(/(<text id="stat-commits"[^>]*>)[^<]*(<\/text>)/, `$1${totalCommits}$2`);
    svgRu = svgRu.replace(/(<text id="stat-prs"[^>]*>)[^<]*(<\/text>)/, `$1${totalPRs}$2`);
    svgRu = svgRu.replace(/(<text id="stat-issues"[^>]*>)[^<]*(<\/text>)/, `$1${totalIssues}$2`);
    svgRu = svgRu.replace(/(<desc id="descId">)(.*?)(<\/desc>)/, `$1Получено звёзд (Stars): ${totalStars}, Коммитов сегодня: ${commitsToday}, Коммитов за неделю: ${commitsWeek}, Коммитов за месяц: ${commitsMonth}, Всего коммитов (Commits): ${totalCommits}, Внешних запросов изменений (Pull Requests): ${totalPRs}, Всего вопросов (Issues): ${totalIssues}$3`);
    fs.writeFileSync('github-stats.svg', svgRu, 'utf8');
  }

  // 6. Обновляем английскую версию Stats SVG
  if (fs.existsSync('github-stats-en.svg')) {
    let svgEn = fs.readFileSync('github-stats-en.svg', 'utf8');
    svgEn = svgEn.replace(/(<text id="stat-stars"[^>]*>)[^<]*(<\/text>)/, `$1${totalStars}$2`);
    svgEn = svgEn.replace(/(<text id="stat-commits-today"[^>]*>)[^<]*(<\/text>)/, `$1${commitsToday}$2`);
    svgEn = svgEn.replace(/(<text id="stat-commits-week"[^>]*>)[^<]*(<\/text>)/, `$1${commitsWeek}$2`);
    svgEn = svgEn.replace(/(<text id="stat-commits-month"[^>]*>)[^<]*(<\/text>)/, `$1${commitsMonth}$2`);
    svgEn = svgEn.replace(/(<text id="stat-commits"[^>]*>)[^<]*(<\/text>)/, `$1${totalCommits}$2`);
    svgEn = svgEn.replace(/(<text id="stat-prs"[^>]*>)[^<]*(<\/text>)/, `$1${totalPRs}$2`);
    svgEn = svgEn.replace(/(<text id="stat-issues"[^>]*>)[^<]*(<\/text>)/, `$1${totalIssues}$2`);
    svgEn = svgEn.replace(/(<desc id="descId">)(.*?)(<\/desc>)/, `$1Stars Received: ${totalStars}, Commits Today: ${commitsToday}, Commits This Week: ${commitsWeek}, Commits This Month: ${commitsMonth}, Total Commits: ${totalCommits}, External Pull Requests: ${totalPRs}, Total Issues: ${totalIssues}$3`);
    fs.writeFileSync('github-stats-en.svg', svgEn, 'utf8');
  }

  // 7. Расчёт текущей и рекордной серий (Streak)
  const monthsRu = ['янв.', 'февр.', 'мар.', 'апр.', 'мая', 'июн.', 'июл.', 'авг.', 'сент.', 'окт.', 'нояб.', 'дек.'];
  const monthsEn = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function formatStreakDate(dateStr, lang) {
    const d = new Date(`${dateStr}T00:00:00Z`);
    const day = d.getUTCDate();
    const month = (lang === 'ru' ? monthsRu : monthsEn)[d.getUTCMonth()];
    return `${day} ${month}`;
  }

  const daysLen = allDays.length;
  let currentStreak = 0;
  let currentStart = null;
  let currentEnd = null;

  const todayObj = allDays[daysLen - 1];
  const yesterdayObj = daysLen > 1 ? allDays[daysLen - 2] : null;

  let startIndex = -1;
  if (todayObj && todayObj.contributionCount > 0) {
    startIndex = daysLen - 1;
  } else if (yesterdayObj && yesterdayObj.contributionCount > 0) {
    startIndex = daysLen - 2;
  }

  if (startIndex !== -1) {
    currentEnd = allDays[startIndex].date;
    let i = startIndex;
    while (i >= 0 && allDays[i].contributionCount > 0) {
      currentStreak++;
      currentStart = allDays[i].date;
      i--;
    }
  }

  let longestStreak = 0;
  let longestStart = null;
  let longestEnd = null;
  let tempStreak = 0;
  let tempStart = null;

  for (let i = 0; i < allDays.length; i++) {
    const day = allDays[i];
    if (day.contributionCount > 0) {
      if (tempStreak === 0) tempStart = day.date;
      tempStreak++;
      if (tempStreak >= longestStreak) {
        longestStreak = tempStreak;
        longestStart = tempStart;
        longestEnd = day.date;
      }
    } else {
      tempStreak = 0;
      tempStart = null;
    }
  }

  const currentRangeRu = currentStart && currentEnd ? (currentStart === currentEnd ? formatStreakDate(currentStart, 'ru') : `${formatStreakDate(currentStart, 'ru')} - ${formatStreakDate(currentEnd, 'ru')}`) : 'Нет серии';
  const currentRangeEn = currentStart && currentEnd ? (currentStart === currentEnd ? formatStreakDate(currentStart, 'en') : `${formatStreakDate(currentStart, 'en')} - ${formatStreakDate(currentEnd, 'en')}`) : 'No streak';

  const longestRangeRu = longestStart && longestEnd ? `${formatStreakDate(longestStart, 'ru')} - ${formatStreakDate(longestEnd, 'ru')}` : 'Нет';
  const longestRangeEn = longestStart && longestEnd ? `${formatStreakDate(longestStart, 'en')} - ${formatStreakDate(longestEnd, 'en')}` : 'None';

  const longestStartYear = longestStart ? new Date(`${longestStart}T00:00:00Z`).getUTCFullYear() : null;
  const longestEndYear = longestEnd ? new Date(`${longestEnd}T00:00:00Z`).getUTCFullYear() : null;

  let longestYearRu = '';
  let longestYearEn = '';
  if (longestStartYear && longestEndYear) {
    if (longestStartYear === longestEndYear) {
      longestYearRu = `${longestStartYear} год.`;
      longestYearEn = `${longestStartYear}`;
    } else {
      longestYearRu = `${longestStartYear} - ${longestEndYear} гг.`;
      longestYearEn = `${longestStartYear} - ${longestEndYear}`;
    }
  }

  // 8. Обновляем русскую версию Streak SVG
  if (fs.existsSync('github-streak.svg')) {
    let streakRu = fs.readFileSync('github-streak.svg', 'utf8');
    streakRu = streakRu.replace(/(<text id="streak-total-commits"[^>]*>)[^<]*(<\/text>)/, `$1${totalCommits}$2`);
    streakRu = streakRu.replace(/(<text id="streak-current-count"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${currentStreak}\n        $2`);
    streakRu = streakRu.replace(/(<text id="streak-current-range"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${currentRangeRu}\n        $2`);
    streakRu = streakRu.replace(/(<text id="streak-longest-count"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${longestStreak}\n        $2`);
    streakRu = streakRu.replace(/(<text id="streak-longest-range"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${longestRangeRu}\n        $2`);
    streakRu = streakRu.replace(/(<text id="streak-longest-year"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${longestYearRu}\n        $2`);
    fs.writeFileSync('github-streak.svg', streakRu, 'utf8');
  }

  // 9. Обновляем английскую версию Streak SVG
  if (fs.existsSync('github-streak-en.svg')) {
    let streakEn = fs.readFileSync('github-streak-en.svg', 'utf8');
    streakEn = streakEn.replace(/(<text id="streak-total-commits"[^>]*>)[^<]*(<\/text>)/, `$1${totalCommits}$2`);
    streakEn = streakEn.replace(/(<text id="streak-current-count"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${currentStreak}\n        $2`);
    streakEn = streakEn.replace(/(<text id="streak-current-range"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${currentRangeEn}\n        $2`);
    streakEn = streakEn.replace(/(<text id="streak-longest-count"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${longestStreak}\n        $2`);
    streakEn = streakEn.replace(/(<text id="streak-longest-range"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${longestRangeEn}\n        $2`);
    streakEn = streakEn.replace(/(<text id="streak-longest-year"[^>]*>)[^<]*(<\/text>)/, `$1\n          ${longestYearEn}\n        $2`);
    fs.writeFileSync('github-streak-en.svg', streakEn, 'utf8');
  }

  console.log(`Updated stats: Stars=${totalStars}, Commits=${totalCommits} (fork=${forkCommits}), PRs=${totalPRs}, Issues=${totalIssues}, Today=${commitsToday}, Week=${commitsWeek}, Month=${commitsMonth}, Streak=${currentStreak}`);
}

main().catch(err => {
  console.error('Error updating stats:', err);
  process.exit(1);
});
