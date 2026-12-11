# DRVO AI COMPANY OS
## MASTER ENGINEERING & CENTRALIZATION PLAN

استكمل تنفيذ مشروع DRVO Agent Control الحالي، ولا تبدأ مشروعًا جديدًا.

أريد تحويل المشروع إلى منصة مركزية احترافية، بحيث أستطيع تطوير جميع مكوناته من GitHub باستخدام Codex Cloud أو Claude أو أي بيئة تطوير أخرى، حتى عندما يكون جهازي الشخصي مغلقًا.

الهدف ليس مجرد رفع الكود، بل إنهاء الاعتماد على الجهاز الشخصي كبيئة تطوير وتحويله إلى Local Execution & Storage Node.

## Current priority — remote development and unified updates

GitHub is the source of truth for all code and approved releases. Development and artifact builds run without the Windows node. Windows and VPS receive approved artifacts when online; neither host builds an update from Git. Keep SQL, conversations, files, credentials, settings, and Chrome execution local.

Build unsigned runtime artifacts on GitHub-hosted runners. The existing trusted publisher signs a release catalog off GitHub after reviewing those artifacts. A single approved catalog identifies Extension, Windows Backend, Local Node/Bridge, Workspace and VPS Backend by version, source commit, compatibility and hash. Cloud signing remains deferred.

Deliver and verify the Update Center, manual and compatible automatic activation, rollback, and retention before expanding remote management. The Chrome extension keeps its existing identity and stable folder and uses Chrome Reload. Windows runtime changes must preserve schema and state. VPS activation reuses its current update command with the signed commit. Existing remote management remains available for later work and does not gate updates.

# 01 — EXECUTION STRATEGY

اعمل وفق CORE-FIRST وCREDIT-EFFICIENT EXECUTION.

- افحص المشروع الحالي قبل تنفيذ أي تغيير.
- استفد من جميع الأكواد والوظائف الموجودة.
- لا تعيد تنفيذ المكونات المكتملة.
- لا تعيد هيكلة المشروع دون ضرورة هندسية.
- لا تضف Dependencies أو Frameworks غير ضرورية.
- نفذ المهام المترابطة في مجموعات لتقليل استهلاك الوقت والـCredits.
- لا تكرر اختبارات كاملة دون سبب؛ نفذ الاختبارات المتأثرة ثم اختبارات التكامل المطلوبة عند نقاط التسليم.
- لا تتوقف عند القرارات البرمجية العادية.
- لا تستهلك السياق في تقارير طويلة أو توثيق مكرر.
- أعطِ الأولوية للوظائف الأساسية والتكامل والتشغيل الفعلي.
- إذا كانت مهمة محجوبة، سجل السبب واستمر في المهام المستقلة المتاحة.
- لا تدّعِ نجاح التنفيذ أو النشر أو الاختبار دون دليل.
- اجمع التدخلات البشرية الضرورية في قائمة واحدة.
- لا تطلب مني إعادة تقديم معلومات موجودة في المشروع.

اقرأ AGENTS.md وMASTER_IMPLEMENTATION_STATUS.md واستخدمهما كمصدر لحالة التنفيذ، مع التحقق من الكود الفعلي.

# 02 — FINAL ARCHITECTURE

## GitHub

Private Repository واحدة باسم DRVO-Agent-Control.

جميع الأكواد البرمجية ومكونات النظام يتم تطويرها من هذه الـRepository.

GitHub هو Single Source of Truth.

## VPS — Central Control Plane

المكونات المستهدفة:

- Workspace Frontend.
- Main Backend.
- Business Logic.
- Project Management.
- Task Management.
- Agent Management.
- Orchestration Engine.
- Intelligence & Context Management.
- Project Manager Logic.
- Supervisor Logic.
- Authentication & Authorization.
- Notifications.
- Virtual Office.
- Reports.
- Remote Device Management.
- Update Management.
- Release Management.

الدومين المقترح:

agents.drvotech.com

## Windows — Local Execution Node

المكونات التي تبقى على الجهاز:

- Chrome Extension.
- ChatGPT Conversations.
- SQL Server.
- Database DRVO_AgentControl.
- Database Adapter.
- Local Bridge.
- Execution Adapter.
- Local File Storage.
- Local Updater.
- Device Health Monitoring.
- Local Security & Execution Safety.

جميع بيانات المشاريع والمحادثات والذاكرة والتاسكات والمرفقات تظل مخزنة محليًا.

الـVPS يمكنه الوصول إلى البيانات المصرح بها عبر اتصال آمن، دون تخزينها بصورة دائمة.

لا تستخدم AI APIs أو Local AI Models بدل محادثات ChatGPT الحالية.

# PHASE 01 — GITHUB CENTRALIZATION

هذه المرحلة أولوية قصوى.

المستودع الحالي موجود بالفعل وكان Public وفق آخر تقرير.

- استخدم المستودع الموجود.
- تحقق من تحويله إلى Private.
- افحص Git Remotes وBranches وHistory.
- افحص الملفات الحالية وتاريخ Git بحثًا عن الأسرار والبيانات الخاصة.
- إذا كانت هناك أسرار منشورة سابقًا، اعتبرها مكشوفة وحدد إجراءات تدويرها وإبطالها.
- لا تعتبر تحويل المستودع إلى Private علاجًا للأسرار التي سبق نشرها.
- جهز .gitignore بصورة صحيحة.
- استبدل الإعدادات الحساسة بـConfiguration Templates.
- راجع ونظف الملفات المؤقتة مثل _tmp-gh-auth.ps1 ولا ترفعها.
- حافظ على Git History.
- لا تستخدم Force Push أو Rewrite History دون موافقتي.

ارفع جميع الأكواد المطلوبة:

- Frontend.
- Backend.
- Chrome Extension.
- Local Node.
- Execution Logic.
- Database Schema & Migrations.
- Shared Components.
- Tests.
- Build Scripts.
- Release Scripts.
- Deployment Scripts.
- Startup Scripts.
- Configuration Templates.
- AGENTS.md.
- MASTER_IMPLEMENTATION_STATUS.md.

استبعد:

- قاعدة البيانات الفعلية.
- بيانات العملاء والمشاريع الفعلية.
- المحادثات والردود والمرفقات.
- Chrome Sessions وCookies.
- Tokens وPasswords وPrivate Keys.
- ملفات Environment الفعلية.
- Sensitive Logs & Screenshots.
- node_modules.
- Caches.
- Temporary Files.
- Redundant Build Artifacts.

تحقق من إمكانية Clone وBuild المشروع من بيئة نظيفة لا تعتمد على مسارات جهازي.

استخدم GitHub Actions أو بيئة بناء معزولة لإثبات ذلك، مع اختبارات Windows المخصصة عند الحاجة.

# PHASE 02 — LOCAL DEVELOPMENT INDEPENDENCE

هذه المرحلة أولوية قصوى قبل الانتقال إلى التطوير السحابي.

أزل اعتماد عملية التطوير والبناء على جهاز Windows الحالي.

- اجعل جميع مسارات المشروع قابلة للتكوين.
- أزل Hardcoded Personal Paths.
- ثبت Dependency Versions وLockfiles.
- وفر Configuration Examples.
- وفر بيئة اختبار معزولة ببيانات تجريبية.
- استخدم Test Adapters أو Mock Services لاختبار الوظائف دون قاعدة البيانات الفعلية.
- لا تستخدم بيانات Mock داخل Production.
- اجعل بناء Chrome Extension ممكنًا من GitHub Actions.
- اجعل بناء Backend وWorkspace وLocal Node ممكنًا من GitHub Actions.
- جهز اختبار توافق SQL Server في بيئة منفصلة عند الحاجة.
- حافظ على البيانات الحالية والإعدادات والمحادثات.
- وفر طريقة واضحة لتثبيت Local Node وتحديثه مستقبلًا.

معيار النجاح:

يمكن تطوير المشروع وتعديل الكود وبناء الإصدارات دون تشغيل جهاز Windows الشخصي.

# PHASE 03 — CORE PROGRAM STABILITY

راجع وأصلح المشاكل الحالية التي تمنع التشغيل الفعلي.

خصوصًا:

- Draft Detection.
- False Positive Unsent Draft.
- Readiness Detection.
- Conversation Binding.
- Conversation Changed.
- Tab Closed.
- UNKNOWN States.
- Submission Verification.
- Auto Continue State Machine.
- Duplicate Commands.
- Runtime Recovery.
- Start New Chat.
- Context Recovery.
- Extension-to-Backend Sync.
- Database Connectivity.
- Agent State Persistence.

آخر إصدار ظاهر في Chrome هو v0.3.4، بينما ظهر Backend v0.3.3.

تحقق من التوافق الفعلي بين المكونات.

لا تفترض أن اختلاف أرقام الإصدارات هو السبب دون دليل.

مشكلة Draft Detection ظهرت حتى بعد تثبيت v0.3.4.

حدد السبب الجذري باستخدام Diagnostic Logs آمنة لا تحتوي على محتوى المحادثات أو المسودات.

اختبر الحالات الفعلية في Chrome باستخدام محادثة تجريبية، ولا تعتبر نجاح Unit Tests وحده إثباتًا للإصلاح.

حافظ على حماية المسودات والموافقة البشرية المطلوبة لكل إرسال، ولا تستخدم طرقًا لتجاوز قيود ChatGPT أو Chrome.

# PHASE 04 — ARCHITECTURE SEPARATION

افصل Main Backend عن Local Execution Node تدريجيًا.

لا تعيد كتابة النظام بالكامل.

انقل منطق إدارة الشركة والمشاريع والتاسكات والتخطيط والإشراف والإدارة المركزية إلى Main Backend المخصص للـVPS.

احتفظ محليًا بمنطق الوصول لقاعدة البيانات والملفات والاتصال بالـExtension وضوابط التنفيذ.

حدد Data Access Contracts واضحة بين Main Backend وLocal Node.

- لا تسمح بتنفيذ Arbitrary SQL من الـVPS.
- لا تعرض قاعدة البيانات للإنترنت.
- حافظ على المعاملات الذرية والاتساق داخل Local Node.
- تجنب الاستعلامات الشبكية المتكررة وغير الضرورية.
- استخدم Batch Operations عند الحاجة.
- اجعل Local Node المصدر المعتمد للبيانات المحلية.
- اجعل Main Backend مسؤولًا عن المنطق الإداري المركزي.
- لا تنشئ نسخًا مكررة من Business Logic.
- حافظ على التوافق مع البيانات الحالية.

استخدم API Versioning وShared Contracts.

اجعل Main Backend قادرًا على بدء التشغيل دون اتصال بالجهاز، مع عرض Device Offline وتعطيل الوظائف التي تحتاج بيانات محلية.

# PHASE 05 — UNIFIED UI/UX

ادمج DRVO Agent Control Workspace وDRVO Web Workspace في واجهة رئيسية موحدة.

اجعل Workspace هي المنتج الرئيسي.

اجعل Chrome Extension واجهة مختصرة للربط والمراقبة والموافقات.

## Main Navigation

- Overview.
- Virtual Office.
- Projects.
- Agents.
- Tasks.
- Execution Center.
- Conversations.
- Memory Center.
- Knowledge.
- Meetings.
- Inbox.
- Reviews.
- Reports.
- Updates.
- Settings.

## Dashboard

اعرض البيانات الفعلية:

- Projects.
- Agents.
- Working.
- Ready.
- Disconnected.
- Blocked.
- Tasks.
- Reviews.
- Approvals.
- Needs Attention.
- Device Health.
- System Health.
- Available Updates.

## Agent Cards

أعد تصميم الكروت لتكون مختصرة ومنظمة.

اعرض:

- Agent Name.
- Role.
- Project.
- Current Task.
- Actual Status.
- Execution Progress.
- Quick Actions.
- Open Conversation.
- Settings.

انقل البرومبتات والإعدادات والروابط والتفاصيل الطويلة إلى Side Drawer.

أضف:

- Grid View.
- List View.
- Search.
- Filters.
- Project Grouping.
- Compact Layout.
- Responsive Layout.
- Mobile Support.

أصلح المساحات الفارغة والتوزيع غير المتوازن الموجود حاليًا.

## Design System

استخدم DRVO Visual Identity:

- Background: #0B0F14.
- Secondary: #151B23.
- Text: #F7F9FC.
- Accent: #7BF36A.

Modern Premium SaaS Design.

دعم RTL/LTR وDark/Light Mode.

استخدم Visual Hierarchy وTypography وSpacing واضحًا.

اجعل المعلومات التقنية متاحة عند الحاجة بدل ازدحام الواجهة.

لا تستخدم Mock Data أو أزرارًا شكلية داخل المنتج الفعلي.

لا تعتبر نجاح التصميم كافيًا دون ربط الوظائف بالبيانات الحقيقية.

# PHASE 06 — UNIFIED RELEASE SYSTEM

أنشئ نظام إصدارات مركزي عبر GitHub Releases.

كل Release يحتوي حسب المكونات المتغيرة على:

- Workspace Package.
- Main Backend Package.
- Chrome Extension Package.
- Local Node Package.
- Local Updater Package.
- Database Migrations.
- Release Manifest.
- SHA-256 Checksums.
- Digital Signature.
- Compatibility Requirements.
- Release Notes.

استخدم:

- Stable Release Channel.
- Component Versioning.
- API Version.
- Database Schema Version.
- Compatibility Matrix.

اجعل كل مكون قابلًا للتحديث بصورة مستقلة عند توافق الإصدارات.

لا تعِد بناء أو تنزيل مكونات لم تتغير دون حاجة.

لا تنشر Release مستقرًا قبل نجاح الاختبارات الأساسية المطلوبة.

احفظ مفاتيح التوقيع والأسرار خارج المستودع والكود.

# PHASE 07 — LOCAL UPDATER

هذه المرحلة مهمة لإنهاء الاعتماد على التثبيت اليدوي.

أنشئ Local Updater خفيفًا ومحدود الصلاحيات.

أضف Update Center داخل Workspace وChrome Extension.

يحتوي على:

- Installed Version.
- Latest Available Version.
- Check for Updates.
- Download & Install.
- Release Notes.
- Compatibility Status.
- Update Progress.
- Restart Required.
- Rollback.

اجعل الـUpdater:

1. يتحقق من أحدث Release معتمد.
2. يتحقق من توافق الإصدارات.
3. ينزل المكونات المطلوبة فقط.
4. يتحقق من التوقيع والـChecksums.
5. يجهز التحديث في مسار مؤقت.
6. يتحقق من عدم وجود عمليات غير محسومة.
7. يحدث المكونات المحلية بأمان.
8. يطبق Migrations عند استيفاء شروط السلامة.
9. يعيد تشغيل المكونات المتأثرة.
10. ينفذ Health Checks.
11. يتراجع بأمان عند فشل التحديث إذا كان الرجوع متوافقًا.
12. ينظف الملفات المؤقتة بعد التحقق.

احفظ بيانات الوصول للمستودع الخاص بطريقة آمنة داخل النظام، وليس داخل الـExtension أو Frontend.

لا تسمح بتنزيل حزم عشوائية أو تنفيذ أوامر عامة من السيرفر.

## Chrome Extension Stable Installation

استخدم مسار تثبيت ثابتًا بعد التحقق من طريقة الحفاظ على Extension ID الحالي.

حافظ على:

- Registered Agents.
- Chrome Storage.
- Conversation Bindings.
- Settings.
- Pairing.
- Database Connectivity.

لا تستخدم Remove للإضافة الحالية.

تحقق من إمكانية نقل مسار التثبيت دون تغيير الهوية أو فقدان البيانات قبل تنفيذ النقل.

استخدم حزم JavaScript محلية معتمدة داخل Extension Package.

لا تشغل Remote Hosted Code.

احترم قيود Chrome Manifest V3.

إذا كانت طريقة التثبيت تحتاج Reload يدويًا، اعرض خطوة واحدة واضحة للمستخدم.

لا تعتبر التحديث ناجحًا قبل التحقق من الإصدار الذي يشغله Chrome فعليًا.

# PHASE 08 — VPS DEPLOYMENT

جهز نشرًا مستقلًا للمشروع على VPS الخاص بي.

الدومين المقترح:

agents.drvotech.com

انشر:

- Workspace Frontend.
- Main Backend.
- Authentication.
- Central Management Logic.
- Secure Gateway.
- Update Management.

لا تنشر:

- SQL Server الفعلي.
- Chrome.
- بيانات المحادثات.
- Local Files.
- Authentication Sessions الخاصة بـChatGPT.
- بيانات المشاريع المحلية.

افحص معمارية الـVPS والخدمات والمنافذ الحالية قبل النشر.

لا تؤثر على Cut Salon أو Opal Poolside أو DRVO AutoResponse أو أي مشروع آخر.

استخدم:

- Nginx.
- HTTPS.
- Dedicated System Service.
- Restricted Service User.
- Secure Environment Configuration.
- Rate Limiting.
- Authentication.
- Authorization.
- Health Checks.
- Deployment Rollback.

اجعل النشر من GitHub Releases المعتمدة.

لا تحتاج عملية نشر Frontend أو Main Backend إلى تشغيل جهاز Windows.

لا تنفذ نشرًا فعليًا قبل توفر صلاحيات الوصول والدومين والتحقق من إعدادات السيرفر.

# PHASE 09 — SECURE LOCAL CONNECTION

أنشئ اتصالًا آمنًا يبدأ من Local Node إلى الـVPS.

اختر أبسط طريقة آمنة مناسبة للمعمارية الحالية، دون خدمات زائدة.

يدعم الاتصال:

- Device Registration.
- Device Authentication.
- Encrypted Transport.
- Heartbeat.
- Automatic Reconnection.
- Request Validation.
- Authorization.
- Idempotency.
- Version Compatibility.
- Connection State.
- Last Seen.
- Database Status.
- Extension Status.

لا تفتح SQL Server أو Local Backend مباشرة للإنترنت.

لا تسمح للـVPS بالوصول إلى Local Secrets أو Chrome Sessions.

لا تسمح للسيرفر بتنفيذ Arbitrary Shell Commands أو Arbitrary SQL.

استخدم Allowlisted Operations واضحة ومحدودة الصلاحيات.

افصل واجهات الإدارة عن وظائف Pairing وLocal Updater الحساسة.

لا تسجل محتوى المحادثات أو بيانات المشاريع في Logs السيرفر.

عند انقطاع الاتصال:

- اعرض Device Offline.
- أوقف العمليات التي تعتمد على الجهاز.
- لا تعرض بيانات قديمة باعتبارها Live.
- لا تكرر الأوامر مجهولة النتيجة.
- استعد الاتصال بأمان عند عودة الجهاز.

# PHASE 10 — UNIFIED WINDOWS STARTUP

طور DRVO.cmd الحالي ليصبح Unified Launcher.

يتحقق من:

- SQL Server.
- Local Node.
- Chrome Connectivity.
- Extension Version.
- Database Connectivity.
- VPS Connection.
- Version Compatibility.
- Pending Updates.

أضف Startup Integration مناسبًا مع Windows دون إنشاء عمليات مكررة.

استخدم أقل قدر ممكن من CPU وRAM.

لا تبدأ إرسال رسائل أو تستأنف أوامر غير مؤكدة دون الموافقة المطلوبة.

أضف إمكانية إيقاف المكونات المحلية بطريقة سليمة.

اجعل الجهاز قادرًا على استقبال الإصدارات المعتمدة عند تشغيله بعد فترة انقطاع.

# PHASE 11 — AI COMPANY MANAGEMENT

استكمل الوظائف الأساسية الموجودة ضمن المعمارية الجديدة:

- Project Manager.
- Supervisor.
- Executor Agents.
- Task Assignment.
- Acceptance Criteria.
- Evidence.
- Independent Review.
- Decisions.
- Meetings.
- Agent Collaboration.
- Memory Center.
- Knowledge Center.
- Context Packages.
- Conversation Recovery.
- Progress Tracking.
- Attention Center.

كل Agent يحتفظ بهويته وتخصصه وسياقه والمشروع المرتبط به.

استخدم محادثات ChatGPT الحالية كمصدر الذكاء وفق التكاملات المدعومة.

لا تضف مزودات ذكاء جديدة دون طلب.

لا تعتبر كلام Agent دليلًا على اكتمال المهمة.

اعتمد على Evidence وAcceptance Criteria وVerified Reviews.

# PHASE 12 — VIRTUAL OFFICE

طور المكتب الافتراضي الحالي ليصبح واجهة إدارة تفاعلية فعلية.

- Projects as Rooms.
- Agents as Employees.
- Working Status.
- Meetings.
- Departments.
- Task Progress.
- Agent Profiles.
- Quick Actions.
- Needs Attention.

استخدم البيانات الحقيقية.

حافظ على الأداء واستهلاك الموارد.

لا تجعل تطوير 3D أو Animations أولوية قبل استقرار النظام الأساسي.

# PHASE 13 — REMOTE MANAGEMENT

اختبر الإدارة من Mobile وDesktop وأجهزة أخرى.

الوظائف المطلوبة:

- Login.
- View Projects.
- View Agents.
- Manage Tasks.
- Review Evidence.
- View Memory.
- Manage Meetings.
- Monitor Execution.
- Prepare Instructions.
- Manage Updates.
- Pause / Stop ضمن الصلاحيات المدعومة.

حافظ على ضوابط الإرسال والموافقات المحلية.

عندما يكون الجهاز الشخصي مغلقًا، يظل الموقع متاحًا، وتظهر حالة Offline بوضوح.

لا تدّعِ توفر بيانات مخزنة محليًا أثناء انقطاع الجهاز.

# PHASE 14 — END-TO-END OPERATIONAL VERIFICATION

استخدم DRVO Team Trial أو مشروعًا تجريبيًا معزولًا.

اختبر دورة العمل:

CEO Goal → Project Manager → Plan → Tasks → Executor → Results → Memory → Supervisor → Corrections → Verified Completion.

اختبر كذلك:

- Clean GitHub Checkout.
- Cloud Build without Personal PC.
- VPS Deployment without Personal PC.
- Local Node Connectivity.
- Local Extension Update.
- Preservation of Existing Agents.
- Device Offline.
- Connection Recovery.
- Restart Recovery.
- Upgrade Compatibility.
- Rollback.
- Real Chrome Readiness.
- Draft Protection.
- Submission Verification.
- Database Connectivity.
- Security Boundaries.

لا تستخدم مشاريع الإنتاج للاختبارات التي قد تعدل البيانات الفعلية.

# PHASE 15 — RESOURCE OPTIMIZATION & PRODUCTION SAFETY

طبق قواعد DRVO TECH الهندسية.

- لا تكرر الخدمات أو قواعد البيانات.
- قلل CPU وRAM وDisk Usage.
- استخدم المكونات الموجودة بدل إنشاء تطبيقات زائدة.
- نظف Build Artifacts وCaches والملفات المؤقتة التي أنشأتها بعد التحقق من عدم الحاجة إليها.
- احتفظ بالإصدار النشط ووسيلة رجوع موثوقة.
- تحقق من قابلية الاستعادة قبل حذف الإصدارات السابقة.
- حدد Retention Policy للملفات والإصدارات.
- لا تحذف بيانات الإنتاج أو الملفات الخاصة أو الجلسات أو Transaction Logs.
- لا تنفذ Database Maintenance مدمرة دون موافقتي.
- لا تعرض الأسرار في التقارير.
- تحقق من Service Health وApplication Functionality.
- اجعل الوقاية من المشاكل المتكررة جزءًا من Deployment Workflows.

# EXECUTION PRIORITIES — IMPORTANT

## P0 — Complete Local Handoff First

نفذ أولًا جميع الأعمال التي تحتاج الوصول إلى الجهاز الحالي:

- GitHub Centralization.
- Secret & History Safety.
- Reproducible Builds.
- Local Configuration Independence.
- تحديد وحماية Extension Identity.
- التحقق من البيانات والإعدادات الحالية.
- Core Chrome Diagnostics.
- Stable Local Installation.
- Local Updater Bootstrap.
- اختبار ترقية محلية فعلية عبر إصدار معتمد.
- رفع كل الأكواد والتغييرات الآمنة إلى GitHub.

أريد الوصول إلى نقطة لا أحتاج بعدها استخدام جهازي الشخصي لتطوير أو بناء المشروع.

## P1 — Continue from GitHub

- Architecture Separation.
- Unified UI/UX.
- VPS Main Backend.
- VPS Deployment.
- Secure Local Connection.
- Release System.
- Remote Management.
- AI Management Integration.

## P2 — After Core Operational Success

- Advanced Virtual Office.
- Additional Animations.
- Advanced Analytics.
- Optional Integrations.
- Secondary Enhancements.

لا تبدأ P2 قبل استقرار P0 وP1.

# HANDOFF REQUIREMENTS

أنشئ أو حدث ملفًا واحدًا مركزيًا:

MASTER_IMPLEMENTATION_STATUS.md

يتضمن:

- Current Architecture.
- Target Architecture.
- Completed Phases.
- Pending Phases.
- Current Versions.
- Known Bugs.
- Actual Test Results.
- Deployment Status.
- Local Installation Status.
- Remaining Blockers.
- Next Executable Task.

احفظ الخطة الكاملة داخل MASTER_IMPLEMENTATION_PLAN.md.

حدث AGENTS.md بقواعد التنفيذ والمعمارية المعتمدة.

لا تضع أسرارًا أو بيانات تشغيل حساسة في هذه الملفات.

يجب أن يستطيع أي Codex Cloud Session جديدة استكمال المشروع من هذه الملفات دون إعادة شرح الخطة.

# FIRST REQUIRED DELIVERY

ابدأ فورًا بتنفيذ P0.

بعد إتمام الأعمال التي تحتاج الجهاز الحالي، تحقق من أن GitHub يحتوي على الكود الكامل، وأن البناء ممكن من بيئة مستقلة.

لا تستهلك الـCredits في إعادة تصميم واسعة أو تطوير Virtual Office قبل إنهاء استقلال التطوير والتحديث المحلي.

إذا توفرت جميع المتطلبات اللازمة، استمر في المراحل التالية.

إذا احتجت VPS Credentials أو DNS أو تدخلًا في Chrome أو موافقة على إجراء حساس، اعزل المهمة المحجوبة وأكمل المهام الأخرى المتاحة.

في النهاية أريد تقريرًا مختصرًا فقط:

- Repository URL.
- Branch.
- Commit SHA.
- Clean Build Result.
- Security Scan Result.
- Local Updater Status.
- Installed Extension Version.
- Completed Phases.
- Remaining Blockers.
- Next Exact Step.

لا تعتبر المشروع مكتملًا إذا بقيت وظائف أساسية غير مختبرة.

CORE PROGRAM FIRST.
MINIMIZE TOKEN AND CREDIT CONSUMPTION.
NO UNNECESSARY REBUILDING.
NO REDUNDANT WORK.
EXECUTE, INTEGRATE, VERIFY, CONTINUE.