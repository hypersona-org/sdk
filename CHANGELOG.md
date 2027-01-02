# Changelog

All notable changes to `@hypersona-org/sdk`. The package follows [semantic versioning](https://semver.org/). Before 1.0.0, a minor version may change the public API; each such change is listed here.

## [0.22.1](https://github.com/hypersona-org/sdk/compare/v0.22.0...v0.22.1) (2027-01-02)


### Package

* ship the app skill once, under skills/hypersona (HYP-162) ([#159](https://github.com/hypersona-org/sdk/issues/159)) ([aa0d496](https://github.com/hypersona-org/sdk/commit/aa0d4969c9b9b3738afc804fb69b055ef4a2d39d))

## [0.22.0](https://github.com/hypersona-org/sdk/compare/v0.21.0...v0.22.0) (2027-01-01)


### Features

* **auth:** ask for what others share only in an app that uses it (THU-1430) ([#129](https://github.com/hypersona-org/sdk/issues/129)) ([7318e96](https://github.com/hypersona-org/sdk/commit/7318e962d4f30a30da63703322f18d358eb60132))
* **auth:** let an app ask to see who its person shares with (HYP-471) ([#157](https://github.com/hypersona-org/sdk/issues/157)) ([460c4f1](https://github.com/hypersona-org/sdk/commit/460c4f125743bdedf0cb6bc397ffc60babe1b3c3))


### Bug Fixes

* **sync:** ask before a removal that was not sent takes a row that was changed since (HYP-468) ([#152](https://github.com/hypersona-org/sdk/issues/152)) ([d5b8cd1](https://github.com/hypersona-org/sdk/commit/d5b8cd1c2622b0307aa9a0fe74b39b79d5bea48f))
* **sync:** forget a removed row's older changes, and play the refused days at random (HYP-468) ([#150](https://github.com/hypersona-org/sdk/issues/150)) ([eb49360](https://github.com/hypersona-org/sdk/commit/eb49360ad7a527e08992cbfa10fb6a7def88b6e0))
* **sync:** keep a new row in the other tab while this one holds it back (HYP-479) ([#156](https://github.com/hypersona-org/sdk/issues/156)) ([2af5104](https://github.com/hypersona-org/sdk/commit/2af5104e78e9932d0dfc4cf5ae04cb5f143cd788))
* **sync:** keep in both tabs what someone else changed while a person types in one (HYP-479) ([#154](https://github.com/hypersona-org/sdk/issues/154)) ([04aeb77](https://github.com/hypersona-org/sdk/commit/04aeb77506c0583df178b8fef658b50f2272f30d))
* **sync:** stop two tabs reading the whole list again and again while one saves (HYP-440) ([#153](https://github.com/hypersona-org/sdk/issues/153)) ([72ee621](https://github.com/hypersona-org/sdk/commit/72ee6219abdaa4c1ef974be398ffaff33de0c61d))

## [0.21.0](https://github.com/hypersona-org/sdk/compare/v0.20.0...v0.21.0) (2027-01-01)


### ⚠ BREAKING CHANGES

* **sharing:** say in sharedByMe whether a share was accepted (HYP-469) ([#144](https://github.com/hypersona-org/sdk/issues/144))

### Features

* **sharing:** say in sharedByMe whether a share was accepted (HYP-469) ([#144](https://github.com/hypersona-org/sdk/issues/144)) ([a7ff45f](https://github.com/hypersona-org/sdk/commit/a7ff45f576e3246a303f5f64d3b986b65d0b8ce2))


### Bug Fixes

* **sync:** keep a removal and ask about a change that met a refusal (HYP-468) ([#147](https://github.com/hypersona-org/sdk/issues/147)) ([ecae9c3](https://github.com/hypersona-org/sdk/commit/ecae9c33dcef076dea561ccfff6725c22b66e5f5))
* **sync:** keep asking about a removal while the row can't be read (HYP-468) ([#149](https://github.com/hypersona-org/sdk/issues/149)) ([971b6ac](https://github.com/hypersona-org/sdk/commit/971b6ac6608436ab79d4d8f4704a9806f38d48dc))
* **sync:** list the newest values of a row that was deleted elsewhere (HYP-468) ([#148](https://github.com/hypersona-org/sdk/issues/148)) ([efe3cf9](https://github.com/hypersona-org/sdk/commit/efe3cf96bf36c9d14ee3209ab196db54b1446639))
* **sync:** show a row that came while the list was still being read (HYP-476) ([#146](https://github.com/hypersona-org/sdk/issues/146)) ([a71edc9](https://github.com/hypersona-org/sdk/commit/a71edc9afa54e55a1037798502ba851b8087fb5c))

## [0.20.0](https://github.com/hypersona-org/sdk/compare/v0.19.0...v0.20.0) (2026-12-31)


### Features

* ship the to-do binding of todo 1.6.0 and ask for the whole major (HYP-166) ([#139](https://github.com/hypersona-org/sdk/issues/139)) ([ff7e156](https://github.com/hypersona-org/sdk/commit/ff7e156b484d9d727f06f2101f615e0eee7f13dc))


### Bug Fixes

* **sync:** say what was typed in a change that was not sent, and keep a deleted row off the screen (HYP-439) ([#138](https://github.com/hypersona-org/sdk/issues/138)) ([fae768e](https://github.com/hypersona-org/sdk/commit/fae768e57821fdafb23af5c5090fd3984dacf9d6))
* **sync:** say what was typed when the rest of a batch meets a deleted row (HYP-466) ([#141](https://github.com/hypersona-org/sdk/issues/141)) ([6e9848d](https://github.com/hypersona-org/sdk/commit/6e9848d61b41863b1493f5f24b12303ee6b13f79))
* **sync:** tell both changes of a row that was deleted elsewhere (HYP-466) ([#142](https://github.com/hypersona-org/sdk/issues/142)) ([ad8e4ef](https://github.com/hypersona-org/sdk/commit/ad8e4efc99d1d94f3edeff34bc01ceecf01992c4))

## [0.19.0](https://github.com/hypersona-org/sdk/compare/v0.18.2...v0.19.0) (2026-12-31)


### Features

* **auth:** say why the server refused a connect or token request (HYP-149) ([#137](https://github.com/hypersona-org/sdk/issues/137)) ([65ff86d](https://github.com/hypersona-org/sdk/commit/65ff86dc0b3cf293e0558147fb05ff8aeaf56b9d))
* **oauth:** name authorization details and the persona name claim under hypersona.org ([#132](https://github.com/hypersona-org/sdk/issues/132)) ([9ac3bf8](https://github.com/hypersona-org/sdk/commit/9ac3bf8f8a4ae18fef2af62175888fd569af79d3))
* **sync:** take the documents along with a search on the first load ([#127](https://github.com/hypersona-org/sdk/issues/127)) ([8415f8d](https://github.com/hypersona-org/sdk/commit/8415f8d635931d554a17968d743b68fba4f21012))


### Bug Fixes

* **sync:** ask about a change that Try again could not store as it was (THU-1408) ([#131](https://github.com/hypersona-org/sdk/issues/131)) ([e7d652a](https://github.com/hypersona-org/sdk/commit/e7d652a4a433af39ac9a21a34d21fe2edaf3889f))
* **sync:** keep a later change when the device's clock is set back (THU-1407) ([#130](https://github.com/hypersona-org/sdk/issues/130)) ([1b5c1ac](https://github.com/hypersona-org/sdk/commit/1b5c1acbe88be24dfd9540420828492a4ac7663b))
* **sync:** keep a refused change of a row that another tab has ([#124](https://github.com/hypersona-org/sdk/issues/124)) ([c47dafb](https://github.com/hypersona-org/sdk/commit/c47dafb25cbf27622d368b98b7fc8fdfe80223d9))
* **sync:** keep each of several refused changes of a row (THU-1422) ([#133](https://github.com/hypersona-org/sdk/issues/133)) ([472d18e](https://github.com/hypersona-org/sdk/commit/472d18e3190b98a4a8ee1a3c3916dd7357470d3c))
* **sync:** read again once a save is done, not over and over while it hangs (THU-1449) ([#135](https://github.com/hypersona-org/sdk/issues/135)) ([e337718](https://github.com/hypersona-org/sdk/commit/e337718b2b3cd2ca5fae45998536be109d6e3e6c))


### Documentation

* track work on our own board ([#136](https://github.com/hypersona-org/sdk/issues/136)) ([5c4f9f1](https://github.com/hypersona-org/sdk/commit/5c4f9f144391f61e5014a7de123e8baebd87b1d1))

## [0.18.2](https://github.com/hypersona-org/sdk/compare/v0.18.1...v0.18.2) (2026-12-30)


### Bug Fixes

* **oauth:** start a connection while an old one ends ([#119](https://github.com/hypersona-org/sdk/issues/119)) ([4b3c49f](https://github.com/hypersona-org/sdk/commit/4b3c49f43b6e281a1eca13abb3d04aefa1cceb95))
* **sync:** keep an edit made as the page closes ([#118](https://github.com/hypersona-org/sdk/issues/118)) ([931b0ad](https://github.com/hypersona-org/sdk/commit/931b0ade79cc77a14d69b59ae4a8559d4d9771b0))
* **sync:** keep both of two refused changes of one row ([#121](https://github.com/hypersona-org/sdk/issues/121)) ([f7428bd](https://github.com/hypersona-org/sdk/commit/f7428bdd3ed424ade88f6db2b4c5be169e706555))
* **sync:** store a new row once when only one of two tries is refused ([#122](https://github.com/hypersona-org/sdk/issues/122)) ([bfbcfed](https://github.com/hypersona-org/sdk/commit/bfbcfed836b8218d203960eb1773b717cb15965b))
* **sync:** store a refused row in a new folder after the page closed ([#123](https://github.com/hypersona-org/sdk/issues/123)) ([ec4962e](https://github.com/hypersona-org/sdk/commit/ec4962ecc4a2421fc7cdfd11c4ad5b3cac0c7b86))

## [0.18.1](https://github.com/hypersona-org/sdk/compare/v0.18.0...v0.18.1) (2026-12-29)


### Documentation

* **skills:** name to-do 1.6.0 in the worked example ([#116](https://github.com/hypersona-org/sdk/issues/116)) ([59eefa3](https://github.com/hypersona-org/sdk/commit/59eefa3f11d3638d6034bf507d4f6450976145f5))

## [0.18.0](https://github.com/hypersona-org/sdk/compare/v0.17.1...v0.18.0) (2026-12-28)


### Features

* let an app work in several personas at once (THU-1259) ([#107](https://github.com/hypersona-org/sdk/issues/107)) ([1d13396](https://github.com/hypersona-org/sdk/commit/1d13396ce8995c16d3d0b5fd5f66677fe461064e))


### Bug Fixes

* ask the server to take the shape a save names ([#111](https://github.com/hypersona-org/sdk/issues/111)) ([d6953b7](https://github.com/hypersona-org/sdk/commit/d6953b7b2e1ebf412dba810242c5610e6e9b32e3))
* **client:** leave a document out of list() when it is deleted while it reads ([#112](https://github.com/hypersona-org/sdk/issues/112)) ([a3a1980](https://github.com/hypersona-org/sdk/commit/a3a1980cf06cd10221e82797b47d7070f04316ab))
* **cli:** start a new package at 1.0.0 ([#106](https://github.com/hypersona-org/sdk/issues/106)) ([c7eebd6](https://github.com/hypersona-org/sdk/commit/c7eebd6a308e573d10a082938970333282365c82))
* **sync:** answer flush() offline when several changes wait ([#113](https://github.com/hypersona-org/sdk/issues/113)) ([b9067dc](https://github.com/hypersona-org/sdk/commit/b9067dc07492b08210724eabcaf8e7a412ac153c))
* **sync:** keep the newer of two refused changes, and a question when a later change is refused (THU-1348) ([#109](https://github.com/hypersona-org/sdk/issues/109)) ([0c6dfec](https://github.com/hypersona-org/sdk/commit/0c6dfec1d93694bb7f33259ef096df039744596d))
* **sync:** keep what the person decides on when the page closes at the wrong moment (THU-1348) ([#108](https://github.com/hypersona-org/sdk/issues/108)) ([46f976e](https://github.com/hypersona-org/sdk/commit/46f976eb0c112e17660f90d34347f0856c3b262b))
* **sync:** leave what someone else changed when a change before was refused ([#103](https://github.com/hypersona-org/sdk/issues/103)) ([021f7d9](https://github.com/hypersona-org/sdk/commit/021f7d95b75dad947cf346cb2d18c3a021caea74))
* **sync:** say waiting for every change that waits after a reload ([#114](https://github.com/hypersona-org/sdk/issues/114)) ([6e86eb1](https://github.com/hypersona-org/sdk/commit/6e86eb127090292e51c60aa777ec75b34656b5e5))
* **sync:** show the last of two edits of one millisecond after a reload ([#115](https://github.com/hypersona-org/sdk/issues/115)) ([b0eeb4a](https://github.com/hypersona-org/sdk/commit/b0eeb4ab7415f0d94d9d48829f1f82ca8052f01f))
* **sync:** wait for the rows when a refused change or a question is answered before they are read (THU-1345) ([#105](https://github.com/hypersona-org/sdk/issues/105)) ([37ae0e2](https://github.com/hypersona-org/sdk/commit/37ae0e2f2fddf21e00e6f25610bc8debc5719176))


### Documentation

* **oauth:** say that people share with the person, not with one persona (THU-1259) ([#110](https://github.com/hypersona-org/sdk/issues/110)) ([330258b](https://github.com/hypersona-org/sdk/commit/330258b8d8bbede766813584277b241f45273a19))
* **skills:** say which field changes need a new major version (THU-781) ([#71](https://github.com/hypersona-org/sdk/issues/71)) ([4e3259b](https://github.com/hypersona-org/sdk/commit/4e3259b5509fd5fb42afb8527203b2f86600bdc3))

## [0.17.1](https://github.com/hypersona-org/sdk/compare/v0.17.0...v0.17.1) (2026-12-28)


### Bug Fixes

* **client:** read folder titles alike whichever kind asks for them first ([#95](https://github.com/hypersona-org/sdk/issues/95)) ([c648c3a](https://github.com/hypersona-org/sdk/commit/c648c3afc6022607bbb7d27f9f68b078dd5e965c))
* **sync:** answer flush, and keep a change that is sent again at once from onStatus ([#101](https://github.com/hypersona-org/sdk/issues/101)) ([ecfded5](https://github.com/hypersona-org/sdk/commit/ecfded53807335728c497452417778153aafe51d))
* **sync:** ask for the catalog, the storage and its folders once for all kinds opened together ([#92](https://github.com/hypersona-org/sdk/issues/92)) ([7abff82](https://github.com/hypersona-org/sdk/commit/7abff823d63305a0281059a3143700a7b2f121df))
* **sync:** catch up in every open tab after a break in live updates ([#98](https://github.com/hypersona-org/sdk/issues/98)) ([d069e8f](https://github.com/hypersona-org/sdk/commit/d069e8f650893a0ef4bf4f6a051255826537afcd))
* **sync:** hear changes of every kind over one event stream and subscription ([#94](https://github.com/hypersona-org/sdk/issues/94)) ([8c5da4f](https://github.com/hypersona-org/sdk/commit/8c5da4fb8086ea3dbc623de2c39a288b5f794202))
* **sync:** keep a newer change by someone else when a removal waited ([#100](https://github.com/hypersona-org/sdk/issues/100)) ([7bfce3b](https://github.com/hypersona-org/sdk/commit/7bfce3bcc117efab86ba9be8a213ee2cb49c2350))
* **sync:** keep a refused change when a later one of the same row waited ([#102](https://github.com/hypersona-org/sdk/issues/102)) ([4005d03](https://github.com/hypersona-org/sdk/commit/4005d036dcc32e41f26d64e11b35a1603345d70c))
* **sync:** retry the rest of a refused batch too ([#99](https://github.com/hypersona-org/sdk/issues/99)) ([19670bc](https://github.com/hypersona-org/sdk/commit/19670bc1a66912274db76cf8e896613fe85874a6))
* **sync:** show a change at once in every open tab ([#97](https://github.com/hypersona-org/sdk/issues/97)) ([927a376](https://github.com/hypersona-org/sdk/commit/927a376641703f22c995fa8179e70d06594ed196))


### Documentation

* say how ServiceSession works and how to try it ([#96](https://github.com/hypersona-org/sdk/issues/96)) ([59f3b57](https://github.com/hypersona-org/sdk/commit/59f3b57a5dedf6f81031560a8e6d84bb83791e31))

## [0.17.0](https://github.com/hypersona-org/sdk/compare/v0.16.0...v0.17.0) (2026-12-27)


### Features

* **connect:** lead the button with the small Hypersona mark ([#90](https://github.com/hypersona-org/sdk/issues/90)) ([4d42d12](https://github.com/hypersona-org/sdk/commit/4d42d120486bb10de8babdf64760aee6b60623fa))
* turn an event's repeat rule into the times it happens ([#89](https://github.com/hypersona-org/sdk/issues/89)) ([7795253](https://github.com/hypersona-org/sdk/commit/7795253ef7fd4c15f73b23e1da6c5f2820296619))

## [0.16.0](https://github.com/hypersona-org/sdk/compare/v0.15.0...v0.16.0) (2026-12-27)


### Features

* **oauth:** let a service work while the person is away ([#88](https://github.com/hypersona-org/sdk/issues/88)) ([e566b7a](https://github.com/hypersona-org/sdk/commit/e566b7a5828d12307100706bf9b08be122ff27fa))
* **sharing:** find handles, ask the person to share, read shares and visit them ([#38](https://github.com/hypersona-org/sdk/issues/38)) ([128a964](https://github.com/hypersona-org/sdk/commit/128a9646c7d208b418fc6de7dd6ac856c1530abe))


### Bug Fixes

* **sync:** send a refused new folder again when it is retried ([#85](https://github.com/hypersona-org/sdk/issues/85)) ([d443b2a](https://github.com/hypersona-org/sdk/commit/d443b2a580ce78e9a6109ebf732e7ce7859eebde))


### Documentation

* say that a connection's subject can be the person ([#86](https://github.com/hypersona-org/sdk/issues/86)) ([7acfd5f](https://github.com/hypersona-org/sdk/commit/7acfd5f7c47658dba8b3f037949ec7c04c049086))

## [0.15.0](https://github.com/hypersona-org/sdk/compare/v0.14.1...v0.15.0) (2026-12-25)


### Features

* **client:** keep an item whose choice the binding does not know (THU-478) ([#72](https://github.com/hypersona-org/sdk/issues/72)) ([08567a7](https://github.com/hypersona-org/sdk/commit/08567a77dfc964535667cb611727c71d3d7c46f4))
* **sync:** keep refused changes and conflicts after a reload (THU-848) ([#70](https://github.com/hypersona-org/sdk/issues/70)) ([227d285](https://github.com/hypersona-org/sdk/commit/227d285d1be163cc429ab8d857f6c27cabe8470d))


### Bug Fixes

* **cli:** print a version's address in the @ form, as the docs write it ([#74](https://github.com/hypersona-org/sdk/issues/74)) ([49bd491](https://github.com/hypersona-org/sdk/commit/49bd491d57eacfc57f6eb3c521619cc46822db32))
* **oauth:** name the persona in use by its storage when an app connects again (THU-1298) ([#79](https://github.com/hypersona-org/sdk/issues/79)) ([09561d3](https://github.com/hypersona-org/sdk/commit/09561d3462c6bb4aaed53fe2b2479fff921b1697))
* **sync:** keep a change made just before the app closes its sync (THU-1301) ([#83](https://github.com/hypersona-org/sdk/issues/83)) ([630625e](https://github.com/hypersona-org/sdk/commit/630625ef339fc2a7e7840b6b34b71ff0f4cf4ea0))
* **sync:** keep a change to a new row whose page closes while the row is stored (THU-1225) ([#76](https://github.com/hypersona-org/sdk/issues/76)) ([8ea777c](https://github.com/hypersona-org/sdk/commit/8ea777cefd67536c5371f768239fbdd9f510ffaf))
* **sync:** keep a new row that is edited at once when the page opens offline (THU-1278) ([#81](https://github.com/hypersona-org/sdk/issues/81)) ([24c25a2](https://github.com/hypersona-org/sdk/commit/24c25a27c5728f378dc0f3555efaacc0c052b0f0))
* **sync:** keep an edit of a new row when pages open and close while it is stored (THU-1281) ([#82](https://github.com/hypersona-org/sdk/issues/82)) ([3801e90](https://github.com/hypersona-org/sdk/commit/3801e9033dbe4226d44eaee26d1fbeeaf3f794e6))
* **sync:** leave a closed page's outbox to the page that has it now (THU-1225) ([#77](https://github.com/hypersona-org/sdk/issues/77)) ([8851daa](https://github.com/hypersona-org/sdk/commit/8851daa2b86d0705b5728da4bb3e11dc69365283))
* **sync:** leave nothing of a closing page on the device after a disconnect (THU-1303) ([#84](https://github.com/hypersona-org/sdk/issues/84)) ([8451c1b](https://github.com/hypersona-org/sdk/commit/8451c1b4f719811cacacdf35c87368a9a449f32a))
* **sync:** show a new row once while a change of an earlier page waits (THU-1225) ([#78](https://github.com/hypersona-org/sdk/issues/78)) ([a0e5995](https://github.com/hypersona-org/sdk/commit/a0e59952b51bda351c68266dea33c20453323930))


### Documentation

* **skills:** give a choice an address that no version changes (THU-1241) ([#75](https://github.com/hypersona-org/sdk/issues/75)) ([fcf1f51](https://github.com/hypersona-org/sdk/commit/fcf1f514ca997ee226551217e712db716c3f37b7))
* **skills:** name the stage People you invite (THU-1064) ([#55](https://github.com/hypersona-org/sdk/issues/55)) ([5e63e00](https://github.com/hypersona-org/sdk/commit/5e63e0060bb0fdbca334857d08a56db14032fd01))

## [0.14.1](https://github.com/hypersona-org/sdk/compare/v0.14.0...v0.14.1) (2026-12-23)


### Bug Fixes

* **client:** keep an item whose choice was saved with an earlier version (THU-1241) ([#67](https://github.com/hypersona-org/sdk/issues/67)) ([5a72417](https://github.com/hypersona-org/sdk/commit/5a724179b4d837138a0dfe7740218777133e53f7))
* **cli:** send check and publish to the hosted service, and name the publish key first ([#61](https://github.com/hypersona-org/sdk/issues/61)) ([5a5d5cc](https://github.com/hypersona-org/sdk/commit/5a5d5cc6d4163a53a6543eda15947a5210a6b08d))
* **sync:** carry a choice list in a file's details (THU-1210) ([#59](https://github.com/hypersona-org/sdk/issues/59)) ([c0dc0b8](https://github.com/hypersona-org/sdk/commit/c0dc0b8d677bcecf38b44fd1c822af52bc28e8a1))
* **sync:** keep a row removed that another tab removed before an app moved (THU-1246) ([#66](https://github.com/hypersona-org/sdk/issues/66)) ([26cd3ac](https://github.com/hypersona-org/sdk/commit/26cd3acfe7f57255a7d00ee061d5a22eded2167a))
* **sync:** let a row be changed while another tab renames it, and a disconnect stay complete ([#58](https://github.com/hypersona-org/sdk/issues/58)) ([5f6daaf](https://github.com/hypersona-org/sdk/commit/5f6daafcbdfbad063209b402d422476b576f0615))
* **sync:** read a row again when its create may have been sent before (THU-1244) ([#65](https://github.com/hypersona-org/sdk/issues/65)) ([b6a05ce](https://github.com/hypersona-org/sdk/commit/b6a05ce4d7353f45d9aba3655e84c63bb53b07aa))
* **sync:** remove the device copy when an app closes before it disconnects ([#57](https://github.com/hypersona-org/sdk/issues/57)) ([5099b2a](https://github.com/hypersona-org/sdk/commit/5099b2a75e4b00372313888bd91db27b6939b649))
* **sync:** send changes of one millisecond in the order they were made (THU-1242) ([#63](https://github.com/hypersona-org/sdk/issues/63)) ([978a203](https://github.com/hypersona-org/sdk/commit/978a203839ad8575f2a21370cc52f99bf86e261c))
* **sync:** send what was left unsent when an app moves to another version of a kind (THU-1239) ([#62](https://github.com/hypersona-org/sdk/issues/62)) ([a99813d](https://github.com/hypersona-org/sdk/commit/a99813d1e361118c6a6df171b627e73938792954))
* **sync:** stop pages from pushing each other out of live updates for good (THU-1250) ([#69](https://github.com/hypersona-org/sdk/issues/69)) ([ea57244](https://github.com/hypersona-org/sdk/commit/ea572444b7326cbfb0b4467940b9098379c17965))
* **sync:** try again when another page took the place made for live updates (THU-1232) ([#68](https://github.com/hypersona-org/sdk/issues/68)) ([1cb4c4f](https://github.com/hypersona-org/sdk/commit/1cb4c4f12a6f28e28fb560da4e561e746b5072c6))

## [0.14.0](https://github.com/hypersona-org/sdk/compare/v0.13.1...v0.14.0) (2026-12-22)


### ⚠ BREAKING CHANGES

* **deps:** require @tanstack/db 1.0.0-rc.1.10 as the sync peer ([#47](https://github.com/hypersona-org/sdk/issues/47))

### Features

* **sync:** show rows as they arrive on a first load ([#50](https://github.com/hypersona-org/sdk/issues/50)) ([f388fe6](https://github.com/hypersona-org/sdk/commit/f388fe6d73f181f914ebec46772f5940b1e7ff2e))


### Bug Fixes

* **deps:** require @tanstack/db 1.0.0-rc.1.10 as the sync peer ([#47](https://github.com/hypersona-org/sdk/issues/47)) ([c5e0448](https://github.com/hypersona-org/sdk/commit/c5e0448917da5bd0380df52cf5e02d9b4bb2b95d))
* **sync:** keep a change made offline in every tab ([#53](https://github.com/hypersona-org/sdk/issues/53)) ([03f8b14](https://github.com/hypersona-org/sdk/commit/03f8b14d63c010beeaaec070d7b05c97f48a97aa))
* **sync:** show what others stored while a write waits, and end the count of waiting changes at 0 ([#56](https://github.com/hypersona-org/sdk/issues/56)) ([ee61610](https://github.com/hypersona-org/sdk/commit/ee61610187a2f9fedb1e7593cdd808090d3f155a))

## [0.13.1](https://github.com/hypersona-org/sdk/compare/v0.13.0...v0.13.1) (2026-12-22)


### Bug Fixes

* **oauth:** read the shared store before start() writes to it ([#49](https://github.com/hypersona-org/sdk/issues/49)) ([629095c](https://github.com/hypersona-org/sdk/commit/629095c8b054c59a016dea55bd716aeb185d87e3))
* **oauth:** stay signed out when disconnect meets a waiting answer ([#48](https://github.com/hypersona-org/sdk/issues/48)) ([442be81](https://github.com/hypersona-org/sdk/commit/442be81692bf561463dfc67058c9f09945cba79b))
* **sync:** keep what a tab wrote when it takes over an older copy ([#52](https://github.com/hypersona-org/sdk/issues/52)) ([77eb8cc](https://github.com/hypersona-org/sdk/commit/77eb8cca1de0a26059ad30309a9900c74a3c856e))
* **sync:** let a row that was just stored be changed while another write is sent ([#51](https://github.com/hypersona-org/sdk/issues/51)) ([9283be6](https://github.com/hypersona-org/sdk/commit/9283be639cedc3e0cc086201329e43eec0af8bae))
* **sync:** look up references once per change, not once per row ([#43](https://github.com/hypersona-org/sdk/issues/43)) ([cce05e2](https://github.com/hypersona-org/sdk/commit/cce05e2cc28518a15dc739d4bd396f02fbb952ac))
* **typegen:** bind a field the context types as xsd:date as a date (THU-1195) ([#41](https://github.com/hypersona-org/sdk/issues/41)) ([375df82](https://github.com/hypersona-org/sdk/commit/375df82ca9861d4499b45bb0fadf44c44cbc13ff))


### Documentation

* **readme:** the Connect sentence is detail.problem.text ([#44](https://github.com/hypersona-org/sdk/issues/44)) ([2da3152](https://github.com/hypersona-org/sdk/commit/2da315241231b1d7e368f78fcaed25c5bbd8621e))
* **skill:** current Claude and ChatGPT steps, the circle, and a base path ([#39](https://github.com/hypersona-org/sdk/issues/39)) ([b19fcc6](https://github.com/hypersona-org/sdk/commit/b19fcc63eb08a0600b287bfeb27382361313e680))

## [0.13.0](https://github.com/hypersona-org/sdk/compare/v0.12.0...v0.13.0) (2026-12-20)


### ⚠ BREAKING CHANGES

* **lws:** `LwsError.code` and `Problem.code` are now `ProblemCode` (a DenialCode or any other string) instead of `DenialCode`. Code that assigns them to a `DenialCode` needs a check.

### Features

* **lws:** keep every problem code, type and Retry-After; 507 is a failed write ([#36](https://github.com/hypersona-org/sdk/issues/36)) ([5dd867d](https://github.com/hypersona-org/sdk/commit/5dd867dd6c06f16822455bad384af0098bca5222))


### Bug Fixes

* **manifest:** generate.folder stays inside the manifest's folder ([#34](https://github.com/hypersona-org/sdk/issues/34)) ([10fdc65](https://github.com/hypersona-org/sdk/commit/10fdc653d635ebb6cefc3211ae8fe9fc454138c3))
* **oauth:** revoke the tokens on disconnect (THU-820) ([#37](https://github.com/hypersona-org/sdk/issues/37)) ([2b38580](https://github.com/hypersona-org/sdk/commit/2b38580bda1c9e46a55d094c77cb3a2ed9aca422))

## [0.12.0](https://github.com/hypersona-org/sdk/compare/v0.11.0...v0.12.0) (2026-12-19)


### Features

* **cli:** add the plain hypersona package that runs the SDK command ([#20](https://github.com/hypersona-org/sdk/issues/20)) ([9f6bf2c](https://github.com/hypersona-org/sdk/commit/9f6bf2c1b8b860eb4b257c4a859c5ab121616077))
* **client:** read who created and last changed a resource ([#25](https://github.com/hypersona-org/sdk/issues/25)) ([f31def5](https://github.com/hypersona-org/sdk/commit/f31def55abe9efc98f63aaea0e0217d75516c5fa))
* **connect:** say why Connect could not start (THU-952) ([#26](https://github.com/hypersona-org/sdk/issues/26)) ([9a95df6](https://github.com/hypersona-org/sdk/commit/9a95df697453c4d5378233be185eea7cdb73c3ee))
* **oauth:** read the persona's name from its own ID token claim ([#32](https://github.com/hypersona-org/sdk/issues/32)) ([0d089e5](https://github.com/hypersona-org/sdk/commit/0d089e567ea29fbc1383bcd1985d3fabd73b7c02))
* **oauth:** take the storage from the token response ([#31](https://github.com/hypersona-org/sdk/issues/31)) ([2de6f57](https://github.com/hypersona-org/sdk/commit/2de6f5751b18296e4504802ede34da3697331ea5))


### Bug Fixes

* **client:** read JSON-LD contexts only from allowed origins ([#30](https://github.com/hypersona-org/sdk/issues/30)) ([89a8d55](https://github.com/hypersona-org/sdk/commit/89a8d550154406db628608d0f7ed7fa9097c357a))
* **sync:** pending() counts a write being sent once ([#33](https://github.com/hypersona-org/sdk/issues/33)) ([9a683c1](https://github.com/hypersona-org/sdk/commit/9a683c1b61c93f423223b14053ac0173a437ea3e))


### Documentation

* link sdk.rdf at hypersona-org after its move ([#28](https://github.com/hypersona-org/sdk/issues/28)) ([ab8bb73](https://github.com/hypersona-org/sdk/commit/ab8bb73abb8221ae44d79917a254072a422deb5d))


### Package

* stop a publish whose skill worked example names an older todo version ([#29](https://github.com/hypersona-org/sdk/issues/29)) ([a5fe86a](https://github.com/hypersona-org/sdk/commit/a5fe86ab39c6920bcccb340c81afac577291f938))

## [0.11.0](https://github.com/hypersona-org/sdk/compare/v0.10.1...v0.11.0) (2026-12-14)


### Features

* **connect:** type the hypersona-connect element for querySelector ([#18](https://github.com/hypersona-org/sdk/issues/18)) ([1385ba8](https://github.com/hypersona-org/sdk/commit/1385ba834117668e06a55b5470f6f8c1c9a90560))


### Documentation

* **skill:** fix the setup dead ends a cold agent run hit ([#17](https://github.com/hypersona-org/sdk/issues/17)) ([64d93c0](https://github.com/hypersona-org/sdk/commit/64d93c07494cea7277697b1d5ecd80f0532ab713))

## [0.10.1](https://github.com/hypersona-org/sdk/compare/v0.10.0...v0.10.1) (2026-12-12)


### Documentation

* **skills:** pick the vocabulary for a shape, with ohi.dev for specialist fields ([#12](https://github.com/hypersona-org/sdk/issues/12)) ([339cd1b](https://github.com/hypersona-org/sdk/commit/339cd1b980129b9df17e70d27aec2077d89f99d5))

## [0.10.0](https://github.com/hypersona-org/sdk/compare/v0.9.0...v0.10.0) (2026-12-11)


### Features

* **typegen:** bind a decimal property as text (THU-1056) ([#11](https://github.com/hypersona-org/sdk/issues/11)) ([c8aaad4](https://github.com/hypersona-org/sdk/commit/c8aaad4cfc7f0b52c1d6c1ed3c40f5b40016b230))


### Bug Fixes

* **shapes:** name a kind of the app's own package in the @ form (THU-1047) ([#10](https://github.com/hypersona-org/sdk/issues/10)) ([b6c59c8](https://github.com/hypersona-org/sdk/commit/b6c59c876641b50a58e1c529c5a40bace03071ec))
* **typegen:** keep published labels inside their comment and refuse a title that is not a type name ([#8](https://github.com/hypersona-org/sdk/issues/8)) ([206e6ab](https://github.com/hypersona-org/sdk/commit/206e6ab60df122677f49d099750e0643b2d33ec1))

## 0.9.0 (2026-12-09)

The first release from [hypersona-org/sdk](https://github.com/hypersona-org/sdk). The code is the same as 0.8.0.

### Documentation

* The `hypersona` agent skill points Claude users at the Hypersona listing in the Claude directory ([07203e1](https://github.com/hypersona-org/sdk/commit/07203e16157cc7c37ea5cd58cf59b1e81ca66f8f))

### Package

* The package ships `SHAPE-FEATURES.md`, the table of shape features that typegen supports, and its `repository` field names hypersona-org/sdk ([dbce958](https://github.com/hypersona-org/sdk/commit/dbce958a7716ae5cab6316b2d876dbd572d261d8))

## [0.8.0](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.7.1...sdk-v0.8.0) (2026-12-08)


### Features

* **client:** let Cursor connect as a reviewed agent (THU-652) ([#875](https://github.com/thundr-be/hypersona-app/issues/875)) ([08d600a](https://github.com/thundr-be/hypersona-app/commit/08d600a99e2c89d6dd57076156180fd1f0fb77c5))


### Bug Fixes

* **mcp:** skills only from shipped and own packages, publish_package is open-world ([#868](https://github.com/thundr-be/hypersona-app/issues/868)) ([59c9676](https://github.com/thundr-be/hypersona-app/commit/59c9676e04dfee9ea66f32de3cc6c900bc46e8a1))
* **mcp:** turn off shape skills behind the shape-skills flag ([#871](https://github.com/thundr-be/hypersona-app/issues/871)) ([ab19520](https://github.com/thundr-be/hypersona-app/commit/ab19520bf8fb9317034881d02f490ace5c779618))

## [0.7.1](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.7.0...sdk-v0.7.1) (2026-12-08)


### Bug Fixes

* **sdk:** require @tanstack/db 1.0.0-rc.1.7 as the sync peer ([#835](https://github.com/thundr-be/hypersona-app/issues/835)) ([c072d90](https://github.com/thundr-be/hypersona-app/commit/c072d909e42463fbc46a54830c8eca29dda459a5))

## [0.7.0](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.6.0...sdk-v0.7.0) (2026-12-06)


### Features

* **sdk:** clearer hypersona CLI output, rich in a terminal and plain in CI ([#820](https://github.com/thundr-be/hypersona-app/issues/820)) ([b0b508e](https://github.com/thundr-be/hypersona-app/commit/b0b508ed8219ed9766da0226666ba36592ea96be))


### Bug Fixes

* **sdk:** print text from the service without control characters ([#822](https://github.com/thundr-be/hypersona-app/issues/822)) ([8d9ed3e](https://github.com/thundr-be/hypersona-app/commit/8d9ed3ed12312842d3e17b2d5015036f458334a5))

## [0.6.0](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.5.1...sdk-v0.6.0) (2026-12-05)


### Features

* **sdk:** write nested nodes typed with their shape's term and short names ([#811](https://github.com/thundr-be/hypersona-app/issues/811)) ([5a01fed](https://github.com/thundr-be/hypersona-app/commit/5a01fedcba1dd8854877ea492eb522b13171cd61))

## [0.5.1](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.5.0...sdk-v0.5.1) (2026-12-04)


### Bug Fixes

* **sdk:** write the context at shapehub.org when ShapeHub lists it there (THU-860) ([#788](https://github.com/thundr-be/hypersona-app/issues/788)) ([a48bd19](https://github.com/thundr-be/hypersona-app/commit/a48bd1918bd5506d80c239f93bfc9ced58750ffa))

## [0.5.0](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.4.0...sdk-v0.5.0) (2026-12-04)


### Features

* **sdk:** createClient takes the storage address Connect gives (THU-843) ([#777](https://github.com/thundr-be/hypersona-app/issues/777)) ([0eb6230](https://github.com/thundr-be/hypersona-app/commit/0eb6230a329d3a97da3fb296172fb8458bced81f))
* **shapehub:** ShapeHub's pages, the SDK, the website and the docs at shapehub.org (THU-860) ([#775](https://github.com/thundr-be/hypersona-app/issues/775)) ([6081276](https://github.com/thundr-be/hypersona-app/commit/608127618109a1fa4e06b4500eedeeabf71fbea0))


### Bug Fixes

* **shapehub:** show the real service address; docs: @ shape IRIs, own client ID documents, docs check in reviews ([#764](https://github.com/thundr-be/hypersona-app/issues/764)) ([7b52eb8](https://github.com/thundr-be/hypersona-app/commit/7b52eb8599c28fb9ff53d6d57f608806866d3d9c))

## [0.4.0](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.3.0...sdk-v0.4.0) (2026-12-03)


### Features

* **sdk:** name a document's own node "[@id](https://github.com/id)": "", never a blank node label ([#729](https://github.com/thundr-be/hypersona-app/issues/729)) ([2dd2195](https://github.com/thundr-be/hypersona-app/commit/2dd21956558d354ed3f7fb4f2771962a494340b1))


### Bug Fixes

* own node as "[@id](https://github.com/id)": "" after update_facts; sync keys a stored row by its resource (THU-802) ([#740](https://github.com/thundr-be/hypersona-app/issues/740)) ([e1502e2](https://github.com/thundr-be/hypersona-app/commit/e1502e2787d2b126911626b1479c6be5ac924afd))
* **sdk:** keep every statement on update, skip unreadable members, match file kinds by major ([#745](https://github.com/thundr-be/hypersona-app/issues/745)) ([becfbdf](https://github.com/thundr-be/hypersona-app/commit/becfbdf1759d2f8cdee8ae72cbae793f13d5d37e))

## [0.3.0](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.2.0...sdk-v0.3.0) (2026-12-02)


### Features

* **sdk:** hypersona init, search and add, with version ranges and a lock file (THU-780) ([#712](https://github.com/thundr-be/hypersona-app/issues/712)) ([77b4037](https://github.com/thundr-be/hypersona-app/commit/77b4037c1f8b18de219fb6587ac14b867ff53591))
* **sdk:** hypersona status says whether a shape version is a draft (THU-784) ([#716](https://github.com/thundr-be/hypersona-app/issues/716)) ([284fb1a](https://github.com/thundr-be/hypersona-app/commit/284fb1a668524e8b905877dc69818c203024cc99))
* **sdk:** ship a shape skill that writes, checks, drafts and releases a package ([#709](https://github.com/thundr-be/hypersona-app/issues/709)) ([e93785e](https://github.com/thundr-be/hypersona-app/commit/e93785ebe13736215836a1f6078a5994438b241e))
* **sdk:** write shape IRIs in the @ form, with sameVersion and compatibleWith (THU-782) ([#719](https://github.com/thundr-be/hypersona-app/issues/719)) ([2ec1f39](https://github.com/thundr-be/hypersona-app/commit/2ec1f391c8677892717473ac5e382bfb3fa26069))

## [0.2.0](https://github.com/thundr-be/hypersona-app/compare/sdk-v0.1.1...sdk-v0.2.0) (2026-12-01)


### Features

* **sdk:** hypersona.json manifest v1 and hypersona shapes pull/build ([#692](https://github.com/thundr-be/hypersona-app/issues/692)) ([db18eff](https://github.com/thundr-be/hypersona-app/commit/db18eff018865b411314bb21aa3c0e06f6c57a4a))
* **shapehub:** draft shape versions, publish --draft and release (THU-773) ([#698](https://github.com/thundr-be/hypersona-app/issues/698)) ([cfd9134](https://github.com/thundr-be/hypersona-app/commit/cfd9134c659f70f201b6eb6be2a88100247cdd72))

## 0.1.2 (unreleased)

### Added

- `hypersona.json`, manifest version 1: the package an app publishes (`publish`), the packages it depends on (`dependencies`) and the kinds it gets typed bindings for (`generate`, each written `package/Kind`). The JSON Schema for editors is at https://hypersona.org/schemas/hypersona.json/v1.json.
- `hypersona shapes pull` writes the binding of each kind under `generate` from the JSON Schema and JSON-LD context ShapeHub serves. `--check` fails when a binding drifted.
- `hypersona shapes build`, and `check` and `publish` without a file, build the package under `publish` from Turtle files with relative IRIs, for the address of the service and the developer name of the publish credential.
- `hypersona shapes check` and `publish` of a version that is already published succeed when the published package is the same, and say to raise the version when it differs.
- `OAuthSession.start` refuses `access` with two different purposes before it sends anything, as the server would.
- `hypersona shapes pull` retries a shape file that answers 404 for a few seconds.
- `hypersona shapes publish --draft` saves a version as a draft that only your own account can use and that the next `publish --draft` replaces, and `hypersona shapes release` fixes it as the published version. `check --draft` checks a package as a draft.

## 0.1.1 (unreleased)

Home folders, the kinds a collection holds, change feeds and fixes to the offline copy.

### Added

- `Lws.follow(endpoint, topic, onEvent, options)` follows what happens in a topic until its signal aborts, and opens the stream again when it ends. `Lws.subscribeWebhook` and `Lws.webhooks` make and list webhook subscriptions. New types `FollowOptions` and `WebhookSubscription`, and `Storage.webhooks` (#627).
- `Lws.head(resource)` reads a resource's server-managed links without its body (#669).
- `TitledContainer.homeOf` names the kinds a folder is the home of, from the server-managed `hs:homeOf` link (#669, THU-761).
- `TitledContainer.holds` names the kinds a collection holds, from the server-managed `hs:holds` link (#671, THU-762).
- `Collection.also` lists the other folders that hold documents of the kind, so documents in an older folder still show (#668).
- `Entity.rest` and the `Rest` type: what a document holds outside its shape, language tags included, kept when the SDK writes the document back (#613).

### Changed

- A collection finds its kind's home through the server's homes endpoint and the Type Index, not by folder title. The server makes the home, titled with the proper plural (People, Memories, Todos), and `Lws.claimHome` asks it to when no home exists yet (#668, THU-759).
- A collection reads every folder of its kind: the home, the folders marked as holding the kind, and the folders with the kind's old title (#671).
- `openSync` keeps one event stream per page, shared by every sync on it, and hands it over when the sync holding it closes (#637, #641).
- The optional peer dependency `@tanstack/db` is now `1.0.0-rc.1.6` (was `1.0.0-rc.1.5`). Apps that use `@hypersona-org/sdk/sync` install that version (#685).

### Fixed

- A change made while the row's insert is still being stored is kept (#611).
- A document is no longer stripped of the facts outside its shape when the SDK writes it (#613).
- An unlisted version of your own package is found by its shape address before review (#626).

The offline copy keeps its device key (the shape name plus "s"), so writes made offline with 0.1.0 are stored after the upgrade.

## 0.1.0 (24 Nov 2026)

The first version for developers outside the Hypersona team.

### Added

- Reads the LWS media types of the drafts of 23 Nov 2026 (THU-649, THU-650): `Lws` asks for container listings, type search pages and subscriptions as `application/ld+json; profile="https://www.w3.org/ns/lws/v1"` and for the storage description as `application/cid`, and still takes `application/lws+json` and `application/lws+cid` from a server that has not moved. `Member.format` comes from the first `representations` entry that names one, or from `format` on the member in the earlier form.
- `@hypersona-org/sdk/sync`: `openSync(client, binding, options)`, an offline-first copy of one shape on TanStack DB. Writes show at once and are stored in the background from an outbox, with `Idempotency-Key` on creates, `If-Match` on changes, a merge per property, and `conflict`, `failed` and `waiting` states the app can show. `batch(change)` makes several inserts and removes one write, stored in order: a write refused for good stops the ones after it, so a move never deletes the original while its copy is not stored. `@tanstack/db` and `@tanstack/offline-transactions` are optional peer dependencies.
- Live updates in `openSync` over the storage's LWS event stream (`live`, default on), with the checks of `refreshEvery` while no stream is open. Only the leading tab listens; a change to a held row is read alone; a renewed subscription replaces the old one on the server.
- `Lws.subscribe`, `Lws.listen` and `Lws.unsubscribe`: an `EventStreamSubscription` and its events, read with `fetch` so the access token goes along. `Storage.notifications`, and `collection.root` and `collection.notifications`, which `remember` keeps too.
- `CreateOptions.idempotencyKey` on `Lws.create`, `Lws.createContainer`, `collection.create` and `client.createContainer`, sent as `Idempotency-Key`.
- `collection.readIfChanged(resource, etag)` and `Lws.readIfChanged`: a conditional read with `If-None-Match`.
- `client.base` and `client.persona`.
- `@hypersona-org/sdk/connect`: the Connect with Hypersona button as a `<hypersona-connect>` element for any web page, with no framework. It matches `HConnectButton` in the Hypersona design system: label, colours, size, states and glyph. Give it an `OAuthSession` and it starts the connection. `attachConnect` gives the same behaviour to a plain `<button>`.
- `assets/connect-button.css` and the two glyph files, for a page with no JavaScript.
- `@hypersona-org/sdk/oauth`: the OAuth client on its own, with no dependencies, for a page without a bundler.
- `LwsError.code`: the denial code (`consent_required`, `insufficient_scope`, `invalid_token`, `invalid_client`, `login_required`, `invalid_target`) from the problem body or the `WWW-Authenticate` challenge, and the server's sentence for the person as the message.
- `skill/SKILL.md` and `skill/examples/`: an agent skill that tells a coding agent how to add Hypersona to an app and how to connect Claude, Claude Code and ChatGPT over MCP. Its first step is to pick a shape from ShapeHub and generate its binding before writing app code, with a to-do app that picks `todo` 1.2.0 as the worked example.
- Apache-2.0 licence, this changelog, a support contact (info@thundr.be), and the package metadata for npm. The package stays `private` until it is published.

### Changed

- **Breaking:** `Lws` sends `credentials: 'omit'`. The access token is an app's only credential; the browser's cookies for the Hypersona service are never sent.
- `openSync` no longer calls `onAuthRequired` once `close()` or `disconnect()` was called. A read sent before a Disconnect and refused after it made Folio Tasks end the session again, which dropped the pending request of the Connect the person had just started (THU-586).

### Already in the package before 0.1.0

`createClient` and typed shape collections, `Lws`, `OAuthSession` with PKCE and pushed authorization requests, `hypersona-typegen`, the `hypersona shapes` command, `@hypersona-org/sdk/validate` and the `todo` 1.0.0 binding.
