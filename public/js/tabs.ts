// Tab switching functionality

const ADVANCED_TABS = ['catalog', 'satellite', 'download', 'convert', 'wfsData'];
const ADVANCED_TAB_STORAGE_KEY = 'chartsProvider.advancedTab';

function lastAdvancedTab(): string {
  try {
    const saved = localStorage.getItem(ADVANCED_TAB_STORAGE_KEY);
    if (saved !== null && ADVANCED_TABS.includes(saved)) {
      return saved;
    }
  } catch {
    // Unavailable storage: open the first advanced tab.
  }
  return ADVANCED_TABS[0];
}

function rememberAdvancedTab(tabName: string): void {
  try {
    localStorage.setItem(ADVANCED_TAB_STORAGE_KEY, tabName);
  } catch {
    // Remembering the tab is a convenience; private windows may refuse it.
  }
}

window.openTab = function (_evt: MouseEvent | null, requested: string): void {
  const tabName = requested === 'advanced' ? lastAdvancedTab() : requested;
  const inAdvanced = ADVANCED_TABS.includes(tabName);
  if (inAdvanced) {
    rememberAdvancedTab(tabName);
  }

  for (const content of Array.from(document.getElementsByClassName('tab-content'))) {
    content.classList.toggle('active', content.id === tabName);
  }
  // Matched by data-tab rather than the clicked button, so links that open
  // an advanced tab from elsewhere light up both Advanced and its sub-tab.
  for (const tab of Array.from(document.getElementsByClassName('tab'))) {
    const name = (tab as HTMLElement).dataset['tab'];
    tab.classList.toggle('active', name === tabName || (inAdvanced && name === 'advanced'));
  }
  document.getElementById('advancedTabs')?.classList.toggle('open', inAdvanced);
  document.getElementById('advancedTabBtn')?.setAttribute('aria-expanded', String(inAdvanced));

  // Trigger logic specific to the activated tab. Optional chaining on
  // every handler so a script that fails to load (network or order)
  // produces a no-op rather than a runtime TypeError.
  if (tabName === 'manage') {
    window.handleManageTabActive?.();
  } else if (tabName === 'download') {
    window.handleDownloadTabActive?.();
  } else if (tabName === 'convert') {
    window.handleConvertTabActive?.();
  } else if (tabName === 'catalog') {
    window.handleCatalogTabActive?.();
  } else if (tabName === 'onlineCharts') {
    window.handleOnlineChartsTabActive?.();
  } else if (tabName === 'satellite') {
    window.handleSatelliteTabActive?.();
  } else if (tabName === 'customCatalogs') {
    window.handleCustomCatalogsTabActive?.();
  } else if (tabName === 'openData') {
    window.handleOpenDataTabActive?.('mbtiles');
  } else if (tabName === 'openDataS100') {
    window.handleOpenDataTabActive?.('s100');
  } else if (tabName === 'wfsData') {
    window.handleWfsTabActive?.();
  }
};
