# S-57 object classes and attributes

Written by `npm run catalogue:s57` (`src/catalog/s57-catalogue-cli.ts`); do
not edit by hand. GDAL's S-57 driver reads them through `S57_CSV`.

- GDAL v3.13.0, `ogr/ogrsf_frmts/s57/data/` (MIT licence): all four files.
- IEHG Inland ENC Feature Catalogue Ed 2.6 corr3 (edition 2.6.0), Inland ENC
  Harmonization Group: the classes and attributes GDAL lacks, and the
  attributes the catalogue binds to classes GDAL has.

Classes added: bcnlat, c_brga, boylat, chkpnt, convyr, cranes, curent, daymar, excnst, flodoc, gatcon, hulkes, lg_sdm, lg_vsp, pipohd, ponton, sensor, slcons, m_sdat, tisdge, uwtroc, vehtrf, m_vdat, wtware, wtwgag.

Attributes added: CATTEV, allcon, amoamp, lc_ase, lc_asi, aptref, bnkwtw, catcbl, lc_cce, lc_cci, catchp, catexs, catfrq, cathlk, catlam, catplg, catrsc, catsen, lc_cse, lc_csi, catslc, cattab, catvtr, catvol, catgag, curvhw, curvlw, curvmw, curvow, lg_des, elevwl, fnctsn, hunits, locmrn, lg_bme, lg_drt, lg_lgs, lg_spd, lg_wdp, mmsico, othnam, hignam, lownam, meanam, sdrlev, vcrlev, shrnum, lg_pbr, refgag, reflev, lg_rel, sdrval, lg_spr, schref, typatn, shptyp, useshp, othwat, higwat, lowwat, meawat, vcrval, lg_wdu, watlev.
