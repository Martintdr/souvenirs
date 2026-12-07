// ================= ELEMENTS =================
const $ = (selector) => document.querySelector(selector);
const $canvas = $("#canvas");
const ctx = $canvas.getContext("2d");

// ================= STATES =================
const STATE_LOADING = "loading";
const STATE_START = "start";
const STATE_PERMISSION = "permission";
const STATE_CAMERA_ERROR = "camera-error";
const STATE_ERROR = "error";
const STATE_JOURNEY = "journey";

// ================= CHAPTERS =================
// what each chapter needs to unlock, and how much help the prompt gives
// (the hints get shorter: the visitor becomes more independent, like I did)
const CHAPTERS = {
    hawaii: { gesture: "shaka", icon: "🤙", text: "Make a shaka and hold it", tip: "Thumb and pinky out, other fingers folded" },
    uk: { gesture: "cup", icon: "☕", text: "Hold up a cup or mug", tip: "Hold it close to the camera. A plain mug works best." },
    japan: { gesture: "peace", icon: "✌️", text: "V sign", tip: "" },
    france: { gesture: "chefkiss", icon: "🤌", text: "Chef's kiss", tip: "" },
    ending: { gesture: "shaka", icon: "🤙", text: "Shaka to print your boarding pass", tip: "" },
};

// the route on the map, split into one leg per flight
const LEGS = [
    "M90 330 C 250 150, 380 110, 480 140",   // 1: Hawaii → UK
    "M480 140 C 650 60, 800 120, 880 220",   // 2: UK → Japan
    "M880 220 C 800 320, 620 280, 505 185",  // 3: Japan → France
];

// the years that pass during each flight (from, to)
const LEG_YEARS = [
    [2022, 2022],   // 1: Hawaii → UK (the "years later" section already counted up to 2022)
    [2022, 2024],   // 2: UK → Japan
    [2024, 2026],   // 3: Japan → France
];

// the whole route as one dashed line in the background
const FULL_ROUTE = "M90 330 C 250 150, 380 110, 480 140 C 650 60, 800 120, 880 220 C 800 320, 620 280, 505 185";

// the same map is used in every route section
const MAP_SVG = `
<svg class="map" viewBox="0 0 1000 500" aria-label="Route from Hawaii via the UK and Japan to France">
    <path d="${FULL_ROUTE}" fill="none" stroke="#d8cfc0" stroke-width="3" stroke-dasharray="6 8" />
    ${LEGS.map((d, i) => `<path class="leg leg-${i + 1}" d="${d}" fill="none" stroke="#c8553d" stroke-width="4" stroke-linecap="round" />`).join("")}
    <g class="stop stop-0"><circle cx="90" cy="330" r="8" /><text x="90" y="365">Hawaii</text></g>
    <g class="stop stop-1"><circle cx="480" cy="140" r="8" /><text x="480" y="118">UK</text></g>
    <g class="stop stop-2"><circle cx="880" cy="220" r="8" /><text x="880" y="258">Japan</text></g>
    <g class="stop stop-3"><circle cx="505" cy="185" r="8" /><text x="545" y="212">France</text></g>
    <path class="plane" d="M-16 -7 L18 0 L-16 7 L-9 0 Z" fill="#2b2a28" />
</svg>`;

// my own Teachable Machine model, trained on my mugs
const MUG_MODEL = "https://teachablemachine.withgoogle.com/models/uKXh-xIdX/model.json";

// ================= VARIABLES =================
let handPose, faceMesh, classifier;
let video, stream;
let hands = [];
let faces = [];
let cupConfidence = 0;

let activeChapter = null;      // the chapter that is pinned right now
let holdPressed = false;       // fallback: hold button or Space bar
const progress = {};           // 0–1 per chapter
const develop = {};            // "polaroid develops" timeline per chapter
const unlocked = new Set();
const splits = [];             // SplitText instances, reverted on restart
let scrollReady = false;
let lastTime = 0;
let lastCheck = 0;

// tiny canvas to measure brightness cheaply
const probe = document.createElement("canvas");
probe.width = 32;
probe.height = 24;
const probeCtx = probe.getContext("2d", { willReadFrequently: true });

// ================= INIT =================
const init = () => {
    setState(STATE_LOADING);

    // limitation: a library didn't load (offline, blocked network…)
    if (typeof ml5 === "undefined" || typeof gsap === "undefined" || typeof ScrollTrigger === "undefined") {
        $("#errorText").textContent = "Some parts of the page didn't load. Check your internet connection and reload.";
        setState(STATE_ERROR);
        return;
    }
    gsap.registerPlugin(ScrollTrigger, SplitText, MotionPathPlugin, DrawSVGPlugin);

    // buttons
    $("#startCamera").addEventListener("click", startCamera);
    $("#startFallback").addEventListener("click", useFallback);
    $("#retry").addEventListener("click", startCamera);
    $("#continueFallback").addEventListener("click", useFallback);
    $("#restart").addEventListener("click", restart);

    // fallback input: hold the button or the Space bar
    $("#hold").addEventListener("pointerdown", () => { holdPressed = true; });
    ["pointerup", "pointerleave", "pointercancel"].forEach(type =>
        $("#hold").addEventListener(type, () => { holdPressed = false; }));
    document.addEventListener("keydown", (e) => {
        if (e.code === "Space" && activeChapter && document.activeElement !== $("#destination")) {
            holdPressed = true;
            e.preventDefault();
        }
    });
    document.addEventListener("keyup", (e) => { if (e.code === "Space") holdPressed = false; });

    // limitation: tab in the background → pause detection
    document.addEventListener("visibilitychange", visibilityHandler);

    setState(STATE_START);
};

// ================= STATE HANDLING =================
const setState = (state) => {
    document.body.dataset.state = state;   // the CSS shows the matching view
    console.log("state →", state);
};

const setInput = (mode) => {               // "camera" or "fallback"
    document.body.dataset.input = mode;
};

// ================= CAMERA FLOW =================
const startCamera = async () => {
    setState(STATE_PERMISSION);
    try {
        // limitation: the camera only works over https or localhost
        if (!window.isSecureContext) throw new Error("The camera only works over https.");

        // load the three models at the same time (stop waiting after 30 s)
        [handPose, faceMesh, classifier] = await withTimeout(Promise.all([
            ml5.handPose({ maxHands: 1, flipped: true }),
            ml5.faceMesh({ maxFaces: 1, refineLandmarks: false, flipped: true }),
            ml5.imageClassifier(MUG_MODEL), 
        ]), 30000, "Hand tracking");

        stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 } });
        video = document.createElement("video");
        video.srcObject = stream;
        video.muted = true;
        video.playsInline = true;
        video.play();
        video.width = 640;      // the models need to know the video size
        video.height = 480;

        // limitation: the camera stops while in use (unplugged, switched off)
        stream.getVideoTracks()[0].addEventListener("ended", cameraEndedHandler);

        handPose.detectStart(video, gotHands);   // handPose runs all the time
        setInput("camera");
        enterJourney();
    } catch (err) {
        console.error(err);
        $("#cameraErrorText").textContent = explainError(err);
        setState(STATE_CAMERA_ERROR);
    }
};

const useFallback = () => {
    if (handPose) handPose.detectStop();
    stopExtraModels();
    if (stream) stream.getTracks().forEach(track => track.stop());
    setInput("fallback");
    enterJourney();
};

const cameraEndedHandler = () => {
    $("#cameraErrorText").textContent = "The camera stopped. Try again, or continue without camera.";
    setActiveChapter(null);
    setState(STATE_CAMERA_ERROR);
};

const visibilityHandler = () => {
    if (!handPose || !video || document.body.dataset.input !== "camera") return;
    if (document.hidden) {
        handPose.detectStop();
        stopExtraModels();
        console.log("tab hidden → detection paused");
    } else {
        handPose.detectStart(video, gotHands);
        startExtraModels();
        console.log("tab visible → detection resumed");
    }
};

// ================= ML CALLBACKS =================
const gotHands = (results) => { hands = results; };
const gotFaces = (results) => { faces = results; };
const gotClassification = (results) => {
    const mug = results.find(r => r.label === "mug");
    cupConfidence = mug ? mug.confidence : 0;
};

// faceMesh and imageClassifier only run in the chapter that needs them (saves performance)
const startExtraModels = () => {
    if (document.body.dataset.input !== "camera" || !activeChapter) return;
    const gesture = CHAPTERS[activeChapter].gesture;
    if (gesture === "chefkiss") faceMesh.detectStart(video, gotFaces);
    if (gesture === "cup") classifier.classifyStart(video, gotClassification);
};

const stopExtraModels = () => {
    if (faceMesh) faceMesh.detectStop();
    if (classifier) classifier.classifyStop();
    faces = [];
    cupConfidence = 0;
};

// ================= THE JOURNEY =================
const enterJourney = async () => {
    setState(STATE_JOURNEY);
    window.scrollTo(0, 0);
    // SplitText needs the handwriting font loaded, otherwise the letters are measured wrong
    await withTimeout(document.fonts.ready, 3000, "Fonts").catch(() => { });
    if (!scrollReady) {
        createScrollAnimations();   // ScrollTrigger can only measure a visible page
        scrollReady = true;
    }
    ScrollTrigger.refresh();
    lastTime = performance.now();
    requestAnimationFrame(loop);
};

const createScrollAnimations = () => {
    // intro title
    gsap.from(".intro-title", { y: 40, opacity: 0, duration: 1, ease: "power3.out" });

    // ScrollTrigger calculates pinned sections from top to bottom,
    // so they have to be created in the same order as on the page
    chapterAnimation("hawaii");
    yearsAnimation();
    routeAnimation(1);
    chapterAnimation("uk");
    routeAnimation(2);
    chapterAnimation("japan");
    routeAnimation(3);
    chapterAnimation("france");
    endingAnimation();
};

// a chapter: pinned while you make its gesture
const chapterAnimation = (id) => {
    const chapter = `#${id}`;
    progress[id] = 0;

    // the polaroid develops: paused, its progress follows the gesture
    develop[id] = gsap.timeline({ paused: true })
        .fromTo(`${chapter} .photo`,
            { filter: "sepia(1) blur(10px) brightness(1.3)" },
            { filter: "sepia(0) blur(0px) brightness(1)", duration: 1, ease: "none" })
        .fromTo(`${chapter} .caption`, { opacity: 0 }, { opacity: 1, duration: 0.4 }, 0.6);

    // entrance, scrubbed with the scroll; the chapter stays pinned for a while
    gsap.timeline({
        scrollTrigger: {
            trigger: chapter,
            start: "top top",
            end: "+=120%",
            pin: true,
            scrub: true,
            onToggle: (self) => setActiveChapter(self.isActive ? id : null),
        },
    })
        .from(`${chapter} .country`, { y: -30, opacity: 0, duration: 0.3 })
        .from(`${chapter} .title`, { y: -40, opacity: 0, duration: 0.4 }, "<")
        .from(`${chapter} .polaroid`, { scale: 0.6, rotate: -15, opacity: 0, duration: 0.6 }, "<")
        .to(`${chapter} .polaroid`, { rotate: 2, duration: 1.4 });   // settles while you wait
};

// years later: the scroll is time passing
const yearsAnimation = () => {
    const startYear = 2013, endYear = 2022;
    gsap.timeline({
        scrollTrigger: {
            trigger: ".years",
            start: "top top",
            end: "+=100%",
            pin: true,
            scrub: true,
            onUpdate: (self) => {
                $("#year").textContent = Math.round(startYear + (endYear - startYear) * self.progress);
            },
        },
    })
        .from(SplitText.create(".years-title", { type: "chars" }).chars, { opacity: 0, y: 30, stagger: 0.05 })
        .from(".years-text", { opacity: 0, y: 20 });
};

// route: one leg per flight. DrawSVG + MotionPath in one timeline, so they stay in sync
// route: one leg per flight. DrawSVG + MotionPath in one timeline, so they stay in sync
const routeAnimation = (leg) => {
    const section = document.querySelector(`.route[data-leg="${leg}"]`);
    section.insertAdjacentHTML("beforeend", MAP_SVG);

    // NEW: a year counter above the map
    const [fromYear, toYear] = LEG_YEARS[leg - 1];
    section.insertAdjacentHTML("afterbegin", `<p class="route-year">${fromYear}</p>`);
    const $year = section.querySelector(".route-year");

    // legs already flown stay drawn, later legs are hidden
    for (let i = 1; i <= LEGS.length; i++) {
        if (i > leg) gsap.set(section.querySelector(`.leg-${i}`), { drawSVG: "0%" });
    }
    section.querySelector(`.stop-${leg}`).classList.add("next");   // where we're flying to
    const path = section.querySelector(`.leg-${leg}`);

    gsap.timeline({
        scrollTrigger: {
            trigger: section,
            start: "top top",
            end: "+=100%",
            pin: true,
            scrub: 1,
            // NEW: the year counts up while the plane flies
            onUpdate: (self) => {
                $year.textContent = Math.round(fromYear + (toYear - fromYear) * self.progress);
            },
        },
    })
        .from(section.querySelector(".route-label"), { opacity: 0, y: 20, duration: 0.2 }, 0)
        .from(path, { drawSVG: "0%", ease: "none", duration: 1 }, 0)
        .to(section.querySelector(".plane"), {
            motionPath: { path: path, align: path, alignOrigin: [0.5, 0.5], autoRotate: true },
            ease: "none",
            duration: 1,
            immediateRender: true,   // put the plane at the start of its leg right away
        }, 0);
};

// ending: "Your turn." types itself; the ending listens for a shaka while it's on screen
const endingAnimation = () => {
    gsap.from(SplitText.create(".ending-title", { type: "chars" }).chars, {
        opacity: 0, y: 30, stagger: 0.06, duration: 0.4,
        scrollTrigger: { trigger: ".ending", start: "top 60%", toggleActions: "play none none reverse" },
    });
    progress.ending = 0;
    ScrollTrigger.create({
        trigger: ".ending",
        start: "top 40%",
        end: "bottom top",
        onToggle: (self) => setActiveChapter(self.isActive ? "ending" : null),
    });
};

// a chapter becomes active when it's pinned; that's when we listen for its gesture
const setActiveChapter = (id) => {
    if (id === activeChapter) return;
    stopExtraModels();
    activeChapter = id;
    holdPressed = false;

    if (!id || unlocked.has(id)) {
        document.body.classList.remove("prompt-on");
        return;
    }
    const chapter = CHAPTERS[id];
    $("#promptIcon").textContent = chapter.icon;
    $("#promptText").textContent = chapter.text;
    $("#promptTip").textContent = chapter.tip;
    $("#promptBar").style.width = `${progress[id] * 100}%`;
    document.body.classList.add("prompt-on");
    startExtraModels();
};

// ================= THE LOOP: gestures → progress → animation =================
const loop = (now) => {
    if (document.body.dataset.state !== STATE_JOURNEY) return;
    const dt = now - lastTime;   // milliseconds since the previous frame
    lastTime = now;

    if (document.body.dataset.input === "camera") drawPreview();

    if (activeChapter && !unlocked.has(activeChapter)) {
        const id = activeChapter;
        const ok = holdPressed || gestureDetected(CHAPTERS[id].gesture);

        // held → builds up (1.5 s); not held → fades back slowly (3 s)
        progress[id] += ok ? dt / 1500 : -dt / 3000;
        progress[id] = Math.min(1, Math.max(0, progress[id]));

        if (develop[id]) gsap.to(develop[id], { progress: progress[id], duration: 0.3, overwrite: true });
        $("#promptBar").style.width = `${progress[id] * 100}%`;

        if (progress[id] >= 1) unlock(id);
        updateTip(now);
    }
    requestAnimationFrame(loop);
};

const unlock = (id) => {
    unlocked.add(id);
    document.body.classList.remove("prompt-on");

    if (id === "ending") {
        printPass();
        return;
    }
    // the memory is written down and kept
    const split = SplitText.create(`#${id} .journal`, { type: "words" });
    splits.push(split);
    gsap.set(`#${id} .journal`, { visibility: "visible" });
    gsap.from(split.words, { opacity: 0, y: 20, stagger: 0.08, duration: 0.5 });
    gsap.to(`#${id} .stamp`, { scale: 1, duration: 0.5, ease: "back.out(2)" });
};

const printPass = () => {
    const destination = ($("#destination").value.trim() || "Anywhere").toUpperCase();
    $("#passDest").textContent = destination;
    gsap.set("#pass", { visibility: "visible" });
    gsap.from("#pass", { y: 60, rotate: -4, opacity: 0, duration: 0.8, ease: "back.out(1.6)" });
    const split = SplitText.create("#passDest", { type: "chars" });
    splits.push(split);
    gsap.from(split.chars, { opacity: 0, stagger: 0.06, delay: 0.4 });
};

// helpful tips while waiting (camera mode): no hand, too dark
const updateTip = (now) => {
    if (document.body.dataset.input !== "camera" || now - lastCheck < 500) return;
    lastCheck = now;
    const base = CHAPTERS[activeChapter].tip;
    const needsHand = CHAPTERS[activeChapter].gesture !== "cup";
    if (brightness() < 60) $("#promptTip").textContent = "It's quite dark. Add some light.";
    else if (needsHand && hands.length === 0) $("#promptTip").textContent = "Show your hand to the camera.";
    else $("#promptTip").textContent = base;
};

// ================= GESTURE RULES =================
const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

const gestureDetected = (gesture) => {
    if (gesture === "cup") return cupConfidence > 0.8;
    const hand = hands[0];
    if (!hand) return false;
    const k = hand.keypoints;
    const palm = distance(k[0], k[9]) || 1;   // wrist → middle knuckle: the hand's size

    // a finger is stretched when its tip is clearly further from the wrist than its middle joint
    const stretched = (tip, joint) => distance(k[0], k[tip]) > distance(k[0], k[joint]) * 1.15;
    const index = stretched(8, 6);
    const middle = stretched(12, 10);
    const ring = stretched(16, 14);
    const pinky = stretched(20, 18);
    const thumbOut = distance(k[4], k[9]) / palm > 0.9;

    if (gesture === "shaka") return thumbOut && pinky && !index && !middle && !ring;
    if (gesture === "peace") return index && middle && !ring && !pinky;
    if (gesture === "chefkiss") return chefKiss(k, palm);
    return false;
};

// chef's kiss: fingertips pinched together AND at the lips
const chefKiss = (k, palm) => {
    const tips = [k[4], k[8], k[12]];   // thumb, index, middle fingertips
    const pinched = Math.max(distance(tips[0], tips[1]), distance(tips[1], tips[2]), distance(tips[0], tips[2])) / palm < 0.6;
    const face = faces[0];
    if (!pinched || !face) return false;

    const lips = { x: face.lips.x + face.lips.width / 2, y: face.lips.y + face.lips.height / 2 };
    const fingers = { x: (tips[0].x + tips[1].x + tips[2].x) / 3, y: (tips[0].y + tips[1].y + tips[2].y) / 3 };
    return distance(fingers, lips) / face.box.width < 0.5;
};

// ================= CAMERA PREVIEW =================
const drawPreview = () => {
    ctx.save();
    ctx.translate(640, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, 0, 0, 640, 480);
    ctx.restore();

    ctx.fillStyle = "#c8553d";
    hands.forEach(hand => hand.keypoints.forEach(p => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 7, 0, 2 * Math.PI);
        ctx.fill();
    }));
};

// ================= RESTART =================
const restart = () => {
    setActiveChapter(null);
    unlocked.clear();
    splits.forEach(split => split.revert());
    splits.length = 0;
    Object.keys(progress).forEach(id => { progress[id] = 0; });
    Object.values(develop).forEach(tl => tl.progress(0));
    gsap.set(".journal", { visibility: "hidden" });
    gsap.set(".stamp", { scale: 0 });
    gsap.set("#pass", { visibility: "hidden" });
    $("#destination").value = "";
    window.scrollTo(0, 0);
    setState(STATE_START);
};

// ================= LIMITATION HELPERS =================
const withTimeout = (promise, ms, what) => {
    const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${what} took too long to load.`)), ms));
    return Promise.race([promise, timeout]);
};

const explainError = (err) => {
    switch (err.name) {
        case "NotAllowedError":
            return "Camera access was blocked. Allow it via the camera icon in the address bar, or continue without camera.";
        case "NotFoundError":
            return "No camera was found on this device.";
        case "NotReadableError":
            return "The camera is being used by another app (Teams, Zoom…). Close it and try again.";
        default:
            return err.message || "Something went wrong while starting the camera.";
    }
};

const brightness = () => {
    probeCtx.drawImage(video, 0, 0, 32, 24);
    const pixels = probeCtx.getImageData(0, 0, 32, 24).data;
    let sum = 0;
    for (let i = 0; i < pixels.length; i += 4) sum += (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
    return sum / (pixels.length / 4);
};

init();
