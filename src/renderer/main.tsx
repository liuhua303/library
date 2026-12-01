import { createRoot } from 'react-dom/client';
import App from './App';
import './styles.css';
import { InstantTranslation } from './components/InstantTranslation';

const root = document.getElementById('root');
if (!root) throw new Error('缺少应用挂载节点。');
createRoot(root).render(new URLSearchParams(location.search).get('view') === 'translation' ? <InstantTranslation /> : <App />);
