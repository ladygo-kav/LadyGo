import React from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import LadyGoApp from './src/LadyGoApp';
import './src/web.css';

const LADYGO_APK_URL = 'https://github.com/ladygo-kav/LadyGo/releases/latest/download/LadyGo.apk';

function playLadyGoTone(kind = 'tap') {
 if (typeof window === 'undefined') return;
 try {
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) return;
  const context = window.__ladygoAudioContext || (window.__ladygoAudioContext = new AudioContextClass());
  if (context.state === 'suspended') context.resume().catch(() => {});
  const now = context.currentTime + 0.008;
  const patterns = {
   tap:        { notes:[740, 988], type:'sine',       step:0.038, peak:0.026, length:0.105 },
   navigation: { notes:[587, 740, 880], type:'sine',  step:0.042, peak:0.032, length:0.13 },
   toggle:     { notes:[660, 880], type:'triangle',  step:0.045, peak:0.03, length:0.12 },
   success:    { notes:[523.25, 659.25, 783.99, 1046.5], type:'sine', step:0.065, peak:0.045, length:0.22 },
   warning:    { notes:[440, 349.23, 293.66], type:'triangle', step:0.075, peak:0.04, length:0.2 },
   notification:{notes:[659.25, 880, 1174.66], type:'sine', step:0.105, peak:0.05, length:0.28 }
  };
  const pattern = patterns[kind] || patterns.tap;
  pattern.notes.forEach((frequency, index) => {
   const start = now + index * pattern.step;
   const oscillator = context.createOscillator();
   const gain = context.createGain();
   const overtone = context.createOscillator();
   const overtoneGain = context.createGain();
   oscillator.type = pattern.type;
   oscillator.frequency.setValueAtTime(frequency, start);
   oscillator.frequency.exponentialRampToValueAtTime(frequency * 1.012, start + 0.07);
   overtone.type = 'sine';
   overtone.frequency.setValueAtTime(frequency * 2.01, start);
   gain.gain.setValueAtTime(0.0001, start);
   gain.gain.exponentialRampToValueAtTime(pattern.peak, start + 0.012);
   gain.gain.exponentialRampToValueAtTime(0.0001, start + pattern.length);
   overtoneGain.gain.setValueAtTime(0.0001, start);
   overtoneGain.gain.exponentialRampToValueAtTime(pattern.peak * 0.16, start + 0.014);
   overtoneGain.gain.exponentialRampToValueAtTime(0.0001, start + pattern.length * 0.72);
   oscillator.connect(gain);
   gain.connect(context.destination);
   overtone.connect(overtoneGain);
   overtoneGain.connect(context.destination);
   oscillator.start(start);
   overtone.start(start);
   oscillator.stop(start + pattern.length + 0.02);
   overtone.stop(start + pattern.length);
  });
 } catch (error) {
  // Audio is optional: blocked autoplay or unsupported devices must never affect ordering.
 }
}

function LadyGoWebSounds() {
 const [enabled, setEnabled] = React.useState(() => {
  try { return window.localStorage.getItem('ladygo-web-sounds') !== 'off'; }
  catch (error) { return true; }
 });
 const enabledRef = React.useRef(enabled);
 React.useEffect(() => { enabledRef.current = enabled; window.__ladygoSoundEnabled = enabled; }, [enabled]);
 React.useEffect(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
  let lastPlayedAt = 0;
  let unlocked = false;
  const unlock = () => {
   if (unlocked) return;
   unlocked = true;
   if (enabledRef.current) playLadyGoTone('tap');
  };
  const handleClick = event => {
   const target = event.target instanceof Element ? event.target : null;
   if (!target || target.closest('[data-ladygo-sound-toggle]') || target.closest('[aria-label^="Выключить звуки LadyGo"]') || target.closest('[aria-label^="Включить звуки LadyGo"]')) return;
   const control = target.closest('button,a,[role="button"],[role="tab"],[role="menuitem"],input[type="checkbox"],input[type="radio"],select');
   if (!control || control.disabled || control.getAttribute('aria-disabled') === 'true') return;
   if (!enabledRef.current) return;
   const now = Date.now();
   if (now - lastPlayedAt < 65) return;
   lastPlayedAt = now;
   if (!unlocked) unlock();
   const label = (control.getAttribute('aria-label') || control.innerText || control.textContent || '').toLowerCase();
   const kind = /удалить|отклонить|отменить|выйти|сбросить/.test(label) ? 'warning'
    : /заказать|подтвердить|сохранить|отправить|начать поездку|завершить поездку|оплатить/.test(label) ? 'success' : 'tap';
   playLadyGoTone(kind);
  };
  const handleChange = event => {
   if (!enabledRef.current || !unlocked) return;
   const target = event.target;
   if (target instanceof Element && target.matches('select,input[type="checkbox"],input[type="radio"]')) playLadyGoTone('tap');
  };
  document.addEventListener('click', handleClick, true);
  document.addEventListener('change', handleChange, true);
  document.addEventListener('keydown', unlock, true);
  let lastNoticeText = '';
  let lastNoticeAt = 0;
  const noticeObserver = typeof MutationObserver !== 'undefined' ? new MutationObserver(records => {
   if (!enabledRef.current || !unlocked) return;
   for (const record of records) {
    const node = record.target instanceof Element ? record.target : record.target?.parentElement;
    const liveRegion = node?.closest('[role="alert"],[role="status"],[aria-live]');
    const message = (liveRegion?.innerText || liveRegion?.textContent || '').replace(/\s+/g, ' ').trim();
    if (!message || message === lastNoticeText || message.length > 240) continue;
    if (!/заказ|водител|прибыл|ожида|поездк|ошиб|подтверж|отклон|отмен|готов|доставк/i.test(message)) continue;
    const now = Date.now();
    if (now - lastNoticeAt < 1800) continue;
    lastNoticeText = message;
    lastNoticeAt = now;
    playLadyGoTone(/ошиб|отклон|отмен/i.test(message) ? 'warning' : 'notification');
    break;
   }
  }) : null;
  if (noticeObserver && document.body) noticeObserver.observe(document.body, {subtree:true,childList:true,characterData:true});
  return () => {
   noticeObserver?.disconnect();
   document.removeEventListener('click', handleClick, true);
   document.removeEventListener('change', handleChange, true);
   document.removeEventListener('keydown', unlock, true);
  };
 }, []);
 const toggle = () => {
  const next = !enabled;
  setEnabled(next);
  enabledRef.current = next;
  try { window.localStorage.setItem('ladygo-web-sounds', next ? 'on' : 'off'); } catch (error) {}
  if (next) playLadyGoTone('notification');
 };
 return <TouchableOpacity
  data-ladygo-sound-toggle="true"
  accessibilityRole="button"
  accessibilityLabel={enabled ? 'Выключить звуки LadyGo' : 'Включить звуки LadyGo'}
  onPress={toggle}
  activeOpacity={0.78}
  style={{position:'absolute',right:12,top:12,zIndex:2147483000,width:42,height:42,borderRadius:21,backgroundColor:'#FFFFFF',borderWidth:1,borderColor:'#DCE9DF',alignItems:'center',justifyContent:'center',shadowColor:'#153A25',shadowOpacity:0.14,shadowRadius:10,shadowOffset:{width:0,height:3},elevation:5}}
 >
  <Text style={{fontSize:19}}>{enabled ? '♫' : '♪̸'}</Text>
 </TouchableOpacity>;
}

class LadyGoWebErrorBoundary extends React.Component {
 constructor(props){super(props);this.state={error:null};}
 static getDerivedStateFromError(error){return{error};}
 componentDidCatch(error,info){console.error('LadyGo web render failed:',error,info?.componentStack||'');}
 render(){
  if(this.state.error)return <View style={{flex:1,minHeight:'100%',justifyContent:'center',alignItems:'center',padding:24,backgroundColor:'#F7F7F2'}}>
   <View style={{width:'100%',maxWidth:480,padding:24,borderRadius:20,backgroundColor:'#FFFFFF',borderWidth:1,borderColor:'#E1E9E2',gap:12}}>
    <Text style={{color:'#13834B',fontWeight:'900',fontSize:24}}>LadyGo</Text><Text style={{color:'#17231C',fontWeight:'800',fontSize:18}}>Не удалось открыть LadyGo</Text>
    <Text style={{color:'#68756D',fontSize:13}}>{String(this.state.error?.message||this.state.error)}</Text>
    <TouchableOpacity onPress={()=>window.location.reload()} style={{minHeight:48,borderRadius:12,backgroundColor:'#13834B',alignItems:'center',justifyContent:'center'}}><Text style={{color:'#FFFFFF',fontWeight:'800'}}>Перезагрузить</Text></TouchableOpacity>
   </View></View>;
  return this.props.children;
 }
}
export default function LadyGoWebRoot(){
 React.useEffect(()=>{if(typeof navigator!=='undefined'&&'serviceWorker'in navigator)navigator.serviceWorker.register('/sw.js').catch(e=>console.warn('LadyGo service worker failed:',e?.message||e));},[]);
 return <View style={{flex:1,minHeight:'100dvh',width:'100%',backgroundColor:'#F7F7F2'}}>
  <LadyGoWebErrorBoundary><LadyGoApp/></LadyGoWebErrorBoundary>
  <LadyGoWebSounds/>
 </View>;
}
