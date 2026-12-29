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
  const now = context.currentTime;
  const notes = kind === 'success' ? [523.25, 659.25, 783.99]
   : kind === 'warning' ? [392, 311]
   : kind === 'notification' ? [659.25, 880, 1046.5]
   : [587.33, 783.99];
  notes.forEach((frequency, index) => {
   const start = now + index * (kind === 'warning' ? 0.075 : 0.055);
   const oscillator = context.createOscillator();
   const gain = context.createGain();
   oscillator.type = kind === 'warning' ? 'triangle' : 'sine';
   oscillator.frequency.setValueAtTime(frequency, start);
   oscillator.frequency.exponentialRampToValueAtTime(frequency * (kind === 'warning' ? 0.88 : 1.035), start + 0.085);
   gain.gain.setValueAtTime(0.0001, start);
   gain.gain.exponentialRampToValueAtTime(kind === 'tap' ? 0.045 : 0.065, start + 0.012);
   gain.gain.exponentialRampToValueAtTime(0.0001, start + (kind === 'tap' ? 0.105 : 0.19));
   oscillator.connect(gain);
   gain.connect(context.destination);
   oscillator.start(start);
   oscillator.stop(start + 0.205);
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
  return () => {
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
